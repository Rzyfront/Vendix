import { Injectable, Logger } from '@nestjs/common';
import { isAlwaysActiveFormat } from '../lib/always-active-formats';
import { Prisma, print_format_type_enum } from '@prisma/client';
import { lockTemplateRow } from '../../templates/core/template-row-lock';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { PrintGatewayService } from './print-gateway.service';
import { PrintFiscalValidatorService } from './print-fiscal-validator.service';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
// [print-editor-dsk P7] — Adapter registry: 11 FormatAdapter records keyed by
// `format_type`. Used here to enforce that `sections` referenced by an
// override or a library template live inside the adapter's
// `availableRegions` allowlist. Keeps AJV (structural) and the adapter
// (per-format capability) as separate concerns.
import { FormatAdapterRegistryService } from './format-adapter-registry.service';
import { regionKindToSectionType, sectionTypeToRegionKind } from '../lib/format-adapter';
import {
  ApplyTicketLogoSizeDto,
  UpdatePrintFormatConfigDto,
} from '../dto/print-format-config.dto';
import {
  CreatePrintTemplateDto,
  PRINT_TEMPLATE_NAME_MAX,
  UpdatePrintTemplateDto,
} from '../dto/print-template.dto';
// [print-editor-dsk P1.1] — AJV runtime validation against definition-v2.schema.json.
// Runs UNCONDITIONALLY now (see `shouldValidateV2Payload` below for why the
// old gate was removed from the call sites) — every non-empty payload is
// normalized with `normalizeDefinition()` first, then validated here.
import { validatePrintFormatDefinition, withoutStoredLegacyErrors } from '../schemas/ajv-instance';
// [print-editor-dsk] — Reescribe los 8 alias camelCase legados
// (`heightMm`, `marginTopMm`, ..., `customLabel`, `companyBlock`) a su
// forma snake_case canónica ANTES de validar, y estampa `v: 2` cuando falta.
// Ver doc del módulo para la razón de cada alias y del estampado.
import { normalizeDefinition } from '../schemas/definition-normalizer';
import { normalizeRollPaper, normalizeTemplateDefinition } from '../lib/normalize-roll-paper';
import { describeDefinitionErrors } from '../schemas/describe-definition-errors';
import { buildPrintVariableCatalog } from '../../templates/variables/print-variables.catalog';
import {
  assertTemplateVariablesValid,
  findInvalidPrintDefinitionVariables,
  markLegacyIssues,
} from '../../templates/variables/template-variables.validator';
import type { TemplateVariableCatalog } from '../../templates/variables/template-variables.types';
import { RequestContextService } from '@common/context/request-context.service';
import { TemplateVersionsService } from '../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../templates/core/templates-usage.service';
import {
  printLibraryRef,
  type TemplateSaveOptions,
} from '../../templates/core/templates.types';
import { PRINT_FORMAT_AVAILABILITY } from '../lib/print-format-availability';
import { isTicketLogo, ticketLogoPresets } from '../lib/print-logo-size';
import { usesKitchenSheet } from '../lib/kitchen-sheet-definition';
import { isPrintFormatCustomized } from '../lib/print-format-customization';
import { collectPrintImageMediaIds } from '../lib/print-image';
import type { PrintFormatDefinition } from '../interfaces/print-format.interface';

/**
 * How a definition is checked: `baselineDefinition` is what is stored (the
 * template edited, the source of a copy, the document Vex started from):
 * a problem it already had never blocks.
 */
export type DefinitionCheckOptions = Pick<TemplateSaveOptions, 'skipVariableValidation'> & {
  baselineDefinition?: Record<string, any> | null;
};

/** One problem of a print definition, with where it is. */
export interface PrintDefinitionIssue {
  field: string;
  message: string;
}

/** Verdict of `reviewTemplateDefinition`: the normalized definition or why not. */
export type PrintDefinitionReview =
  | { ok: true; definition: Record<string, any> }
  | { ok: false; error_code: string; message: string; issues: PrintDefinitionIssue[] };

const MAX_REVIEW_ISSUES = 25;

/**
 * Issues of a rejected definition: each AJV error with its path, each invalid
 * variable or each section outside the adapter's regions; otherwise the
 * message itself (fiscal and disclaimer rules).
 */
function definitionReviewIssues(
  message: string,
  details: { errors?: unknown; issues?: unknown; offending?: unknown } | undefined,
): PrintDefinitionIssue[] {
  const list = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value)
      ? value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
      : [];
  const text = (value: unknown, fallback: string): string =>
    typeof value === 'string' && value.trim() ? value : fallback;

  const issues: PrintDefinitionIssue[] = [
    ...list(details?.errors).map((err) => ({
      field: text(err.instancePath, '/'),
      message: [text(err.message, 'valor no válido'), err.params ? JSON.stringify(err.params) : '']
        .filter(Boolean)
        .join(' '),
    })),
    ...list(details?.issues).map((item) => ({
      field: text(item.field, ''),
      message: text(item.message, message),
    })),
    ...list(details?.offending).map((item) => ({
      field: `sections[id=${text(item.sectionId, '?')}]`,
      message: `El formato no admite la sección «${text(item.type, '?')}».`,
    })),
  ];
  return (issues.length ? issues : [{ field: '', message }]).slice(0, MAX_REVIEW_ISSUES);
}

/** What a store format prints: the template it points at plus its overrides. */
export interface PrintFormatSnapshot {
  template_id: number | null;
  overrides: Record<string, any> | null;
}

/** Content of a library or store template, as stored in its versions. */
export interface PrintTemplateSnapshot {
  name: string;
  description: string | null;
  definition: Record<string, any>;
}

/** `{}` and `null` overrides print the same (no customization): both are `null`. */
export function printFormatSnapshot(
  config: { template_id: number | null; overrides: unknown } | null | undefined,
): PrintFormatSnapshot {
  const overrides = config?.overrides as Record<string, any> | null | undefined;
  return {
    template_id: config?.template_id ?? null,
    overrides: overrides && Object.keys(overrides).length ? overrides : null,
  };
}

export function printTemplateSnapshot(template: {
  name: string;
  description: string | null;
  definition: unknown;
}): PrintTemplateSnapshot {
  return {
    name: template.name,
    description: template.description,
    definition: (template.definition ?? {}) as Record<string, any>,
  };
}

/**
 * @deprecated [print-editor-dsk] — La validación pasó a ser INCONDICIONAL:
 * `updateStoreFormat()` y `createLibraryTemplate()` ya no consultan esta
 * compuerta antes de llamar a `validatePrintFormatDefinition()`. Existía
 * porque ningún escritor del repositorio emitía `v: 2` nunca — así que AJV
 * jamás corría y `additionalProperties: false` nunca disparaba; un campo
 * con el nombre equivocado (p. ej. un alias camelCase legado) se guardaba
 * tal cual y el compositor, que solo lee las claves snake_case, lo omitía
 * en silencio. Respuesta 200 con el dato perdido, no un error visible.
 *
 * Ahora el flujo es siempre `normalizeDefinition()` → `validatePrintFormatDefinition()`
 * → persistir lo normalizado, salvo cuando `overrides`/`definition` es
 * `null` o `{}` (no-op legítimo de "limpiar personalización" en el override
 * de tienda). No se borra esta función sin permiso explícito del usuario —
 * queda sin consumidores.
 */
function shouldValidateV2Payload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const v = (payload as Record<string, unknown>).v;
  return v === 2;
}

/**
 * [print-editor-dsk] — Un `overrides`/`definition` `null` o `{}` (objeto sin
 * llaves) es el no-op legítimo de "limpiar personalización" / "sin cambios
 * estructurales" — NO debe pasar por `normalizeDefinition()` ni por
 * `validatePrintFormatDefinition()`, porque un objeto vacío nunca podría
 * satisfacer `required: ["v", "paper"]` del schema v2. `undefined` (el
 * campo ni siquiera se envió) se trata igual por el llamador: no entra a
 * esta función porque las ramas de `updateStoreFormat()` ya distinguen
 * "campo ausente" de "campo presente" antes de decidir si normalizar.
 */
function isEmptyDefinitionPayload(payload: unknown): boolean {
  if (payload === null || payload === undefined) return true;
  if (typeof payload !== 'object' || Array.isArray(payload)) return false;
  return Object.keys(payload as Record<string, unknown>).length === 0;
}

/**
 * [print-editor-dsk P7] — Validate that every `section.type` referenced by
 * a v2 payload lives inside the adapter's `availableRegions` allowlist.
 *
 * Called AFTER the AJV shape check (so `sections` is already a valid array)
 * and BEFORE persisting overrides or templates. A section that names a
 * region the format doesn't expose (e.g. `qr_block` on `pos_sale_ticket`,
 * `fiscal_block` on `dispatch_note`) is rejected with
 * `PRINT_CONFIG_VALIDATION_001` — same HTTP shape as a failed AJV
 * validation, so the editor surfaces a single coherent error channel.
 *
 * `sectionType` values that don't map to any known `RegionKind` (forward
 * compatibility with future compositor types) are NOT rejected — the
 * adapter table is a superset of what the canvas exposes, not the wire
 * format. We deliberately err on the side of allowing unknown types: a
 * newer compositor may add a section kind the adapter hasn't been taught
 * about yet, and persisting it should not block.
 */
function assertSectionsWithinAdapterRegions(
  formatType: print_format_type_enum,
  payload: Record<string, any> | null | undefined,
  adapters: FormatAdapterRegistryService,
  baseline?: Record<string, any> | null,
): void {
  if (!payload || !Array.isArray(payload.sections)) return;
  const allowed = new Set(adapters.availableRegions(formatType as string));
  // QUI-1199 · a section the stored definition already had (same id and
  // type) prints today: it never blocks a save or a copy, like the variables.
  const stored = new Set(
    (Array.isArray(baseline?.sections) ? baseline.sections : [])
      .filter((section: unknown) => section && typeof section === 'object')
      .map((section: Record<string, any>) => `${section.id}\u0000${section.type}`),
  );

  const offending: Array<{ sectionId: string; type: string }> = [];
  for (const section of payload.sections as Array<Record<string, any>>) {
    if (!section || typeof section !== 'object') continue;
    const sectionId =
      typeof section.id === 'string' ? section.id : '(missing-id)';
    const sectionType =
      typeof section.type === 'string' ? section.type : '';
    const regionKind = sectionTypeToRegionKind(sectionType);
    // Unknown section.type — leave it alone; see function header comment.
    if (regionKind === null) continue;
    if (!allowed.has(regionKind) && !stored.has(`${sectionId}\u0000${sectionType}`)) {
      offending.push({ sectionId, type: sectionType });
    }
  }

  if (offending.length > 0) {
    throw new VendixHttpException(
      ErrorCodes.PRINT_CONFIG_VALIDATION_001,
      // QUI-1199 (S9): en español y con los tipos admitidos, porque llega a la
      // persona (422) y a Vex, que corrige su propuesta con este texto.
      `Este formato no admite ${offending.length === 1 ? 'la sección' : 'las secciones'} ${offending
        .map((item) => `«${item.type}» (${item.sectionId})`)
        .join(', ')}. Tipos de sección con región propia que admite: ${[...allowed]
        .map(regionKindToSectionType)
        .join(', ')}.`,
      { offending, allowedRegions: [...allowed] },
    );
  }
}

export const ALL_FORMAT_TYPES: print_format_type_enum[] = [
  'pos_sale_ticket',
  'pos_electronic_invoice',
  'sales_order_invoice',
  'dispatch_note',
  'quotation',
  'credit_note',
  'purchase_order',
  'transfer_note',
  'fiscal_electronic_invoice',
  'fiscal_credit_note',
  'kitchen_ticket',
  'dispatch_ticket',
  'dispatch_route',
  'withholding_practiced',
  'withholding_suffered',
  'withholding_employee_certificate',
  'cash_session_close',
];

export const FORMAT_TYPE_METADATA: Record<
  print_format_type_enum,
  { name: string; category: string; icon: string; engine: 'html' | 'pdf' }
> = {
  pos_sale_ticket: { name: 'Ticket de Venta POS', category: 'Ventas POS', icon: 'receipt', engine: 'html' },
  pos_electronic_invoice: { name: 'Factura Electrónica POS (80mm)', category: 'Ventas POS', icon: 'receipt-text', engine: 'html' },
  sales_order_invoice: { name: 'Factura de Venta / Orden', category: 'Ventas', icon: 'file-text', engine: 'html' },
  dispatch_note: { name: 'Remisión / Despacho', category: 'Logística', icon: 'truck', engine: 'html' },
  quotation: { name: 'Cotización Comercial', category: 'Comercial', icon: 'file-spreadsheet', engine: 'html' },
  credit_note: { name: 'Nota Crédito Comercial', category: 'Ventas', icon: 'corner-down-left', engine: 'html' },
  purchase_order: { name: 'Orden de Compra', category: 'Compras', icon: 'shopping-cart', engine: 'html' },
  transfer_note: { name: 'Traslado entre Tiendas', category: 'Inventario', icon: 'arrow-left-right', engine: 'html' },
  fiscal_electronic_invoice: { name: 'Factura Electrónica (DIAN)', category: 'Facturación', icon: 'shield-check', engine: 'html' },
  fiscal_credit_note: { name: 'Nota Crédito Electrónica', category: 'Facturación', icon: 'file-minus', engine: 'html' },
  kitchen_ticket: { name: 'Ticket de Cocina (KDS)', category: 'Restaurante', icon: 'utensils', engine: 'html' },
  dispatch_ticket: { name: 'Tiquete de Despacho', category: 'Logística', icon: 'package', engine: 'html' },
  dispatch_route: { name: 'Ruta (DSD)', category: 'Logística', icon: 'route', engine: 'html' },
  withholding_practiced: { name: 'Certificado Retención Practicada', category: 'Tributario', icon: 'file-minus', engine: 'html' },
  withholding_suffered: { name: 'Certificado Retención Sufrida', category: 'Tributario', icon: 'file-plus', engine: 'html' },
  withholding_employee_certificate: { name: 'Certificado Laboral Empleado', category: 'Tributario', icon: 'file-badge', engine: 'html' },
  cash_session_close: { name: 'Cierre de Caja', category: 'Ventas POS', icon: 'wallet', engine: 'html' },
};

@Injectable()
export class PrintFormatsService {
  private readonly logger = new Logger(PrintFormatsService.name);

  constructor(
    private readonly storePrisma: StorePrismaService,
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly gateway: PrintGatewayService,
    private readonly fiscalValidator: PrintFiscalValidatorService,
    private readonly registry: DocumentDataProviderRegistry,
    // [print-editor-dsk P7] — DI for the adapter registry, used to enforce
    // `availableRegions` allowlist on overrides / template definitions.
    private readonly adapterRegistry: FormatAdapterRegistryService,
    private readonly versions: TemplateVersionsService,
    private readonly usage: TemplatesUsageService,
  ) {}

  /**
   * QUI-1199 (S7, D12) — Catálogo de variables del formato: las rutas reales
   * del modelo de impresión más las que declara su provider. Es la misma
   * lista que publica `GET store/templates/variables` y con la que se valida
   * el guardado.
   */
  getVariableCatalog(formatType: print_format_type_enum): TemplateVariableCatalog {
    return buildPrintVariableCatalog(
      formatType,
      this.registry.getProvider(formatType).getAvailableTokens(),
    );
  }

  /**
   * QUI-1199 (D11) — 422 `TEMPLATE_VARIABLE_INVALID_001` si la plantilla
   * personalizada o el contenido libre de una sección usa una variable que el
   * formato no tiene. Solo al guardar: lo ya guardado se sigue imprimiendo
   * igual que antes.
   */
  private assertDefinitionVariables(
    formatType: print_format_type_enum,
    definition: Record<string, any> | null | undefined,
    baseline?: Record<string, any> | null,
  ): void {
    const catalog = this.getVariableCatalog(formatType);
    const found = findInvalidPrintDefinitionVariables(catalog, definition);
    // Invalid variables already in what is stored never block another save.
    assertTemplateVariablesValid(
      baseline ? markLegacyIssues(found, findInvalidPrintDefinitionVariables(catalog, baseline)) : found,
    );
  }

  /**
   * Fiscal rules at save time reject only what the stored definition did
   * not already break: every rule the draft breaks must already be broken by
   * what is stored. A store whose saved format predates a rule can still
   * change its font size, or fix one of two missing sections (the message
   * changes, the format got better).
   */
  /**
   * True when every fiscal rule `next` breaks was already broken by `before`
   * (compared rule by rule, never by message): fixing one of two legacy
   * problems is an improvement and saves.
   */
  private breaksOnlyStoredFiscalRules(
    formatType: print_format_type_enum,
    next: PrintFormatDefinition,
    before: PrintFormatDefinition,
  ): boolean {
    const broken = new Set(this.fiscalValidator.saveComplianceViolations(formatType, before));
    const now = this.fiscalValidator.saveComplianceViolations(formatType, next);
    if (now.length === 0 || !now.every((rule) => broken.has(rule))) return false;
    this.logger.warn(`Saving ${formatType} with legacy fiscal rule(s): ${now.join(', ')}`);
    return true;
  }

  private assertSaveComplianceNoWorse(
    formatType: print_format_type_enum,
    next: PrintFormatDefinition,
    previous: () => Promise<PrintFormatDefinition | null> | PrintFormatDefinition | null,
  ): Promise<void> {
    return (async () => {
      try {
        this.fiscalValidator.assertSaveCompliance(formatType, next);
      } catch (error) {
        if (!(error instanceof VendixHttpException)) throw error;
        let before: PrintFormatDefinition | null = null;
        try {
          before = await previous();
        } catch {
          before = null;
        }
        if (before && this.breaksOnlyStoredFiscalRules(formatType, next, before)) return;
        throw error;
      }
    })();
  }

  /**
   * Lista el catálogo de los 10 formatos con el estado actual para la tienda
   */
  async listStoreFormats(storeId: number, organizationId: number) {
    const storeConfigs = await this.storePrisma.store_print_format_configs.findMany({
      where: { store_id: storeId },
      include: { template: true },
    });

    const configMap = new Map<print_format_type_enum, any>();
    for (const cfg of storeConfigs) {
      configMap.set(cfg.format_type, cfg);
    }

    return ALL_FORMAT_TYPES.map((type) => {
      const cfg = configMap.get(type);
      const meta = FORMAT_TYPE_METADATA[type];
      return {
        format_type: type,
        name: meta.name,
        category: meta.category,
        icon: meta.icon,
        engine: meta.engine,
        is_configured: Boolean(cfg),
        is_active: isAlwaysActiveFormat(type) || (cfg?.is_active ?? true),
        always_active: isAlwaysActiveFormat(type),
        gateway_enabled: cfg?.gateway_enabled ?? false,
        template_name: cfg?.template?.name || (cfg?.overrides ? 'Personalizado (Overrides)' : 'Por defecto del sistema'),
        template_id: cfg?.template_id ?? null,
        is_customized: isPrintFormatCustomized(cfg),
        /** QUI-1199 D17: `editable`, `not_editable_here` or `no_current_use`. */
        availability: PRINT_FORMAT_AVAILABILITY[type] ?? 'editable',
        updated_at: cfg?.updated_at || null,
      };
    });
  }

  /**
   * Obtiene la configuración detallada de un formato de impresión
   */
  async getStoreFormatDetail(storeId: number, formatType: print_format_type_enum) {
    // D108: reading a format never seeds its row; the first print
    // or the first save creates it.
    const effective = await this.gateway.resolveEffectiveConfig(storeId, formatType, undefined, { seed: false });
    const provider = this.registry.getProvider(formatType);
    const meta = FORMAT_TYPE_METADATA[formatType];

    const storeConfig = await this.storePrisma.store_print_format_configs.findFirst({
      where: { store_id: storeId, format_type: formatType },
      include: { template: true },
    });

    return {
      format_type: formatType,
      name: meta.name,
      category: meta.category,
      is_active: effective.is_active,
      always_active: isAlwaysActiveFormat(formatType),
      gateway_enabled: effective.gateway_enabled,
      is_customized: effective.is_customized,
      template_id: storeConfig?.template_id || null,
      template_name: storeConfig?.template?.name || null,
      definition: effective.definition,
      overrides: storeConfig?.overrides || null,
      available_tokens: provider.getAvailableTokens(),
      // QUI-1443: la tienda sigue con su comanda anterior y puede pasarse.
      ...(formatType === 'kitchen_ticket' && {
        new_design_available: await this.offersKitchenSheet(storeId, effective.definition),
      }),
    };
  }

  private async offersKitchenSheet(storeId: number, printed: PrintFormatDefinition): Promise<boolean> {
    if (!printed.custom_template?.trim() && usesKitchenSheet(printed)) return false;
    return usesKitchenSheet(await this.gateway.resolveBaseDefinition(storeId, 'kitchen_ticket', null));
  }

  /**
   * QUI-1443 · «Usar la nueva comanda»: vuelve al diseño de fábrica y conserva
   * el papel, las copias, la impresión automática y el valor de los productos. Lo que había queda en el
   * historial, como con cualquier guardado.
   */
  async useNewKitchenDesign(storeId: number, organizationId: number) {
    const { definition } = await this.gateway.resolveEffectiveConfig(storeId, 'kitchen_ticket', undefined, {
      seed: false,
    });
    return this.updateStoreFormat(
      storeId,
      organizationId,
      'kitchen_ticket',
      {
        template_id: null,
        overrides: {
          v: 2,
          paper: definition.paper,
          ...(definition.show_item_values === true && { show_item_values: true }),
        },
      } as UpdatePrintFormatConfigDto,
      { label: 'Nueva comanda' },
    );
  }

  /**
   * Actualiza o crea la configuración y overrides para un formato en la tienda
   */
  async updateStoreFormat(
    storeId: number,
    organizationId: number,
    formatType: print_format_type_enum,
    dto: UpdatePrintFormatConfigDto,
    options: TemplateSaveOptions = {},
  ) {
    // Formato siempre activo (p. ej. `cash_session_close`): desactivarlo se
    // rechaza de forma explícita; cualquier otro payload persiste `true`.
    if (isAlwaysActiveFormat(formatType) && dto.is_active === false) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_CONFIG_VALIDATION_001,
        'El formato Cierre de Caja no se puede desactivar',
      );
    }
    const alwaysActive = isAlwaysActiveFormat(formatType);

    // [print-editor-dsk] — Normalización + validación INCONDICIONAL (ver
    // `shouldValidateV2Payload` arriba para el porqué del cambio). `null` o
    // `{}` siguen siendo el no-op legítimo de "limpiar personalización":
    // ni se normalizan ni se validan. Cualquier otro payload se normaliza
    // primero (alias camelCase legados → snake_case, `v` estampado si
    // falta) y LO NORMALIZADO es lo que se valida, se usa en el chequeo de
    // regiones del adapter, se funde para el chequeo fiscal, y finalmente
    // se persiste — nunca el payload crudo.
    const existing = await this.storePrisma.store_print_format_configs.findFirst({
      where: { store_id: storeId, format_type: formatType },
    });
    const rawOverrides = dto.overrides;
    const overridesIsNoop = isEmptyDefinitionPayload(rawOverrides);
    let normalizedOverrides: Record<string, any> | null | undefined = rawOverrides as
      | Record<string, any>
      | null
      | undefined;

    if (rawOverrides !== undefined && !overridesIsNoop) {
      normalizedOverrides = normalizeRollPaper(
        normalizeDefinition(rawOverrides) as Record<string, any>,
      );

      // The reference of what was already saved is what the store
      // printed before this save: the assigned (or system) template merged
      // with its overrides, the same `previous` of the fiscal rule below.
      // The editor marks as inherited what comes from that merged
      // definition, so comparing against the raw overrides turned the
      // template's own variables into «new» ones.
      const baseline = await this.storedFormatBaseline(storeId, formatType, existing);

      const result = validatePrintFormatDefinition(normalizedOverrides);
      // A pattern the stored definition already broke never blocks.
      const errors = withoutStoredLegacyErrors(result.errors, normalizedOverrides, baseline);
      if (errors.length) {
        throw new VendixHttpException(
          ErrorCodes.PRINT_CONFIG_VALIDATION_001,
          describeDefinitionErrors(errors),
          { errors },
        );
      }

      // [print-editor-dsk P7] — Per-format region allowlist (runs after AJV
      // shape validation so `sections` is already a valid array).
      assertSectionsWithinAdapterRegions(
        formatType,
        normalizedOverrides,
        this.adapterRegistry,
        baseline,
      );

      if (!options.skipVariableValidation) {
        this.assertDefinitionVariables(formatType, normalizedOverrides, baseline);
      }

      await this.assertPrintImagesOwned(storeId, normalizedOverrides);
    }

    // QUI-1199 (E-P14): la plantilla que se asigna debe ser del sistema o de
    // la organización de la tienda y del mismo formato. Sin esto, cualquier id
    // ajeno quedaba guardado y se imprimía (y el detalle lo devolvía). Solo se
    // comprueba cuando cambia: el editor reenvía el `template_id` vigente en
    // cada guardado y una asignación previa nunca debe impedir guardar.
    if (typeof dto.template_id === 'number' && dto.template_id !== existing?.template_id) {
      const assignable = await this.gateway.isTemplateAssignable(storeId, formatType, dto.template_id);
      if (!assignable) {
        throw new VendixHttpException(
          ErrorCodes.PRINT_TEMPLATE_NOT_FOUND_001,
          'La plantilla elegida no existe o no está disponible para este formato.',
        );
      }
    }

    // Si se están enviando overrides con definición estructurada o custom,
    // validar fiscalmente lo que de verdad se imprimirá: la base vigente tras
    // guardar (plantilla asignada o del sistema) fundida con los overrides
    // nuevos mediante el mismo `mergeDefinition` del render (QUI-1199, E-P10).
    // Antes se fundía en superficial sobre la definición con los overrides
    // VIEJOS, y podía aceptar o rechazar algo distinto de lo impreso.
    // R6.2 también al cambiar de plantilla sin overrides: lo que se imprimirá
    // es la plantilla nueva fundida con los overrides vigentes (revisión H6).
    const templateChangedOnFePos =
      formatType === 'pos_electronic_invoice' &&
      dto.template_id !== undefined &&
      dto.template_id !== (existing?.template_id ?? null);
    if (normalizedOverrides || templateChangedOnFePos) {
      const templateId = dto.template_id !== undefined ? dto.template_id : existing?.template_id ?? null;
      const base = await this.gateway.resolveBaseDefinition(storeId, formatType, templateId);
      const effectiveOverrides =
        rawOverrides !== undefined ? normalizedOverrides : (existing?.overrides as Record<string, any> | null);
      const merged = this.gateway.mergeDefinition(base, effectiveOverrides ?? {});
      await this.assertAutoPrintAllowed(storeId, formatType, merged, () =>
        this.storedFormatBaseline(storeId, formatType, existing ?? null),
      );
      if (normalizedOverrides) {
        await this.assertSaveComplianceNoWorse(formatType, merged, async () => {
          if (!existing?.overrides) return null;
          const previousBase = await this.gateway.resolveBaseDefinition(storeId, formatType, existing.template_id ?? null);
          return this.gateway.mergeDefinition(previousBase, existing.overrides as Record<string, any>);
        });
      }
    }

    // The original is stored BEFORE the first overwrite (a failure stops
    // the save instead of losing what the format printed). Only when
    // the request carries content: the on/off and gateway switches change
    // nothing a version holds, so they never depend on writing one.
    if (rawOverrides !== undefined || dto.template_id !== undefined) {
      await this.versions.captureOriginal('print', formatType, printFormatSnapshot(existing));
    }

    let result;
    if (existing) {
      result = await this.storePrisma.store_print_format_configs.update({
        where: { id: existing.id },
        data: {
          is_active: alwaysActive ? true : dto.is_active !== undefined ? dto.is_active : existing.is_active,
          gateway_enabled: dto.gateway_enabled !== undefined ? dto.gateway_enabled : existing.gateway_enabled,
          template_id: dto.template_id !== undefined ? dto.template_id : existing.template_id,
          overrides: rawOverrides !== undefined ? (normalizedOverrides as any) : existing.overrides,
          updated_at: new Date(),
        },
        include: { template: true },
      });
    } else {
      result = await this.storePrisma.store_print_format_configs.create({
        data: {
          store_id: storeId,
          organization_id: organizationId,
          format_type: formatType,
          is_active: alwaysActive ? true : dto.is_active ?? true,
          gateway_enabled: dto.gateway_enabled ?? true,
          template_id: dto.template_id || null,
          overrides: (normalizedOverrides as any) || null,
        },
        include: { template: true },
      });
    }

    // QUI-1199 (D9): every change of what the format prints is a version.
    // Switching the gateway or the format on and off is not (same content).
    await this.versions.record({
      channel: 'print',
      ref: formatType,
      before: printFormatSnapshot(existing),
      after: printFormatSnapshot(result),
      source: options.source,
      label: options.label,
    });

    return this.getStoreFormatDetail(storeId, formatType);
  }

  /**
   * QUI-1442 · «Aplicar a todos mis tickets»: el mismo tamaño de logo en cada
   * formato que la tienda imprime en rollo. Cada uno conserva el resto de su
   * diseño y sus interruptores, y queda en su historial como cualquier
   * guardado. Un formato que no se puede guardar no detiene a los demás: se
   * devuelve con su motivo. Los de texto libre no cambian y van en `skipped`.
   */
  async applyTicketLogoSize(storeId: number, organizationId: number, dto: ApplyTicketLogoSizeDto) {
    const updated: { format_type: print_format_type_enum; name: string }[] = [];
    const failed: { format_type: print_format_type_enum; name: string; message: string }[] = [];
    const skipped: { format_type: print_format_type_enum; name: string }[] = [];
    for (const formatType of ALL_FORMAT_TYPES) {
      if ((PRINT_FORMAT_AVAILABILITY[formatType] ?? 'editable') !== 'editable') continue;
      const { name } = FORMAT_TYPE_METADATA[formatType];
      try {
        const { definition, is_active, gateway_enabled } = await this.gateway.resolveEffectiveConfig(
          storeId,
          formatType,
          undefined,
          { seed: false },
        );
        if (!isTicketLogo(formatType, definition.paper)) continue;
        // Una plantilla de texto libre dibuja (o no) su propio logo.
        if (definition.custom_template?.trim()) {
          skipped.push({ format_type: formatType, name });
          continue;
        }
        const { position, ...logo } = definition.logo ?? {};
        await this.updateStoreFormat(
          storeId,
          organizationId,
          formatType,
          {
            is_active,
            gateway_enabled,
            overrides: {
              ...definition,
              logo: {
                ...logo,
                // «Ancho» manda sobre la medida: al elegir una, vuelve al centro.
                ...(position && { position: position === 'full' ? 'center' : position }),
                size_mm: dto.preset ? ticketLogoPresets(definition.paper)[dto.preset] : dto.size_mm,
                sizing: 'fit',
              },
            },
          },
          { label: 'Tamaño del logo en todos los tickets' },
        );
        updated.push({ format_type: formatType, name });
      } catch (error) {
        this.logger.warn(
          `Tamaño del logo no aplicado a ${formatType} (tienda ${storeId}): ${(error as Error)?.message}`,
        );
        failed.push({
          format_type: formatType,
          name,
          message:
            error instanceof VendixHttpException
              ? error.message
              : 'No se pudo guardar este ticket. Inténtalo de nuevo.',
        });
      }
    }
    return { updated, skipped, failed };
  }

  /**
   * Restablece la configuración de un formato a los defaults del sistema
   */
  async resetStoreFormatToDefault(storeId: number, formatType: print_format_type_enum) {
    const existing = await this.storePrisma.store_print_format_configs.findFirst({
      where: { store_id: storeId, format_type: formatType },
    });

    await this.versions.captureOriginal('print', formatType, printFormatSnapshot(existing));
    // Only the design goes back to the system template. The row stays, with
    // its switches: a format the store turned off (`is_active=false`) or sent
    // through the gateway must not come back on because the design was reset,
    // and the factory version only records the design (`template_id`,
    // `overrides`), so restoring it could not bring those switches back.
    if (existing) {
      await this.storePrisma.store_print_format_configs.update({
        where: { id: existing.id },
        data: { template_id: null, overrides: Prisma.DbNull },
      });
    }

    // QUI-1199 (D10): restoring to factory keeps what the store had as a
    // version, so it can be restored back.
    await this.versions.record({
      channel: 'print',
      ref: formatType,
      before: printFormatSnapshot(existing),
      after: printFormatSnapshot(null),
      source: 'factory',
      label: 'Restaurado de fábrica',
    });

    return { success: true, message: 'Configuración restablecida a los valores por defecto del sistema.' };
  }

  /**
   * Activa el flag gateway_enabled para un formato
   */
  async activateGateway(storeId: number, organizationId: number, formatType: print_format_type_enum) {
    await this.updateStoreFormat(storeId, organizationId, formatType, { gateway_enabled: true });
    return { format_type: formatType, gateway_enabled: true };
  }

  /**
   * Desactiva el flag gateway_enabled (revierte a legacy emitter)
   */
  async deactivateGateway(storeId: number, organizationId: number, formatType: print_format_type_enum) {
    await this.updateStoreFormat(storeId, organizationId, formatType, { gateway_enabled: false });
    return { format_type: formatType, gateway_enabled: false };
  }

  // ============================================
  // BIBLIOTECA DE ORGANIZACIÓN (TEMPLATES COMPARTIDOS)
  // ============================================

  async listLibraryTemplates(
    organizationId: number,
    formatType?: print_format_type_enum,
    storeId?: number,
  ) {
    const where: Prisma.print_templatesWhereInput = {
      OR: [{ is_system: true }, this.visibleToStore(organizationId, storeId)],
    };

    if (formatType) {
      where.format_type = formatType;
    }

    // `withoutScope()` es deliberado, no un descuido de alcance.
    //
    // `this.orgPrisma.print_templates` (el getter por defecto) pasa por
    // `OrganizationPrismaService.applyOrganizationScoping`, que para modelos
    // sin `SCOPE_OVERRIDES` inyecta `organization_id: context.organization_id`
    // como llave HERMANA del `where` del llamador (no dentro de un `AND`
    // explícito) — ver `organization-prisma.service.ts`. Con un `OR` de primer
    // nivel como el de arriba, Postgres exige AMBAS condiciones: el `OR` de
    // esta consulta Y la igualdad inyectada. Las plantillas de sistema
    // (`is_system = true`) tienen `organization_id = NULL` a propósito —son de
    // TODAS las organizaciones—, así que la igualdad inyectada las descarta
    // siempre. Medido en vivo el 2026-08-24: con 10 plantillas de sistema y 1
    // de la organización 6, `GET /store/print-formats/library` devolvía **1**
    // fila en vez de **11** — el catálogo entero desaparecía en silencio, sin
    // error, y parecía que la biblioteca compartida no existía.
    //
    // El alcance real de esta consulta ya está impuesto A MANO en el `OR` de
    // arriba con el `organizationId` recibido por parámetro (nunca del
    // contexto de otro tenant), así que `withoutScope()` no abre nada: sólo
    // evita que la capa de scoping genérica AND-ee una igualdad que este
    // modelo, por diseño, no puede satisfacer para sus filas de sistema.
    return this.orgPrisma.withoutScope().print_templates.findMany({
      where,
      include: {
        author: {
          select: { id: true, first_name: true, last_name: true, email: true },
        },
      },
      orderBy: [{ is_system: 'desc' }, { created_at: 'desc' }],
    });
  }

  /**
   * The store's and organization's own templates for the module
   * listing, without `definition`: system templates are the formats
   * themselves there, so they are not read at all. Same visibility and
   * `withoutScope()` reason as {@link listLibraryTemplates}.
   */
  listOwnLibraryTemplateSummaries(organizationId: number, storeId: number) {
    return this.orgPrisma.withoutScope().print_templates.findMany({
      where: { is_system: false, ...this.visibleToStore(organizationId, storeId) },
      select: {
        id: true,
        format_type: true,
        name: true,
        description: true,
        is_system: true,
        store_id: true,
        created_by: true,
        is_shared: true,
        created_at: true,
        updated_at: true,
        author: { select: { first_name: true, last_name: true } },
      },
      orderBy: { created_at: 'desc' },
    });
  }

  async createLibraryTemplate(
    organizationId: number,
    userId: number,
    dto: CreatePrintTemplateDto,
  ) {
    const normalizedDefinition = this.validateTemplateDefinition(
      dto.format_type as print_format_type_enum,
      dto.definition,
    );
    assertNoGalleryImages(normalizedDefinition);

    return this.orgPrisma.print_templates.create({
      data: {
        organization_id: organizationId,
        created_by: userId,
        format_type: dto.format_type,
        name: dto.name,
        description: dto.description || null,
        definition: normalizedDefinition as Prisma.InputJsonValue,
        is_system: false,
        is_shared: dto.is_shared ?? true,
      },
    });
  }

  /**
   * Applies a library template to the store's format. Scoped like every other
   * library read (`getLibraryTemplate`): a system template, one of the
   * organization or one of THIS store; a template private to another store is
   * a 404 even inside the same organization.
   */
  async cloneTemplateToStore(
    storeId: number,
    organizationId: number,
    templateId: number,
  ) {
    const template = await this.getLibraryTemplate(storeId, organizationId, templateId);

    await this.updateStoreFormat(storeId, organizationId, template.format_type, {
      template_id: template.id,
      overrides: {},
      is_active: true,
      gateway_enabled: true,
    });

    return this.getStoreFormatDetail(storeId, template.format_type);
  }

  /**
   * Shares an ORGANIZATION template with the stores of the organization.
   * Same scope and edit rules as editing it: a template
   * private to another store is a 404, a system one is protected, and one that
   * belongs to a store is never shared (it is private by design, D5).
   */
  async updateTemplateShareState(
    storeId: number | null,
    organizationId: number,
    templateId: number,
    isShared: boolean,
  ) {
    const template = await this.getEditableLibraryTemplate(storeId, organizationId, templateId);

    if (template.store_id !== null) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Una plantilla de la tienda es privada y no se puede compartir. Duplícala como plantilla de la organización para compartirla.',
      );
    }

    return this.orgPrisma.print_templates.update({
      where: { id: template.id },
      data: { is_shared: isShared, updated_at: new Date() },
    });
  }

  /**
   * pos-venta-completada R6.2 — emisión ≠ impresión. La factura electrónica POS
   * no puede quedar configurada para imprimirse sola si la tienda no la emite
   * sola (`invoicing.pos.auto_emit`, apagado por defecto): se rechaza con 400.
   * Se puede emitir solo sin imprimir, nunca imprimir solo sin emitir solo.
   *
   * Decisión: apagar `auto_emit` NO reescribe el flag ya guardado; el runtime
   * del POS exige ambos (`canAutoPrint` del front), así que un flag que quedó
   * en `true` no imprime nada mientras la emisión automática esté apagada.
   *
   * Por eso sólo se rechaza la TRANSICIÓN a `true`: si lo guardado ya lo tenía
   * en `true` (p. ej. se apagó `auto_emit` después, o lo trae la plantilla
   * base), cualquier otro cambio del formato se debe poder guardar. Antes ese
   * flag heredado devolvía 400 en cada guardado con la casilla bloqueada en el
   * editor: el formato quedaba imposible de editar (revisión H2).
   */
  private async assertAutoPrintAllowed(
    storeId: number,
    formatType: print_format_type_enum | string,
    definition: Record<string, any> | null | undefined,
    previous?: () => Promise<Record<string, any> | null | undefined>,
  ): Promise<void> {
    if (formatType !== 'pos_electronic_invoice') return;
    if (definition?.paper?.auto_print !== true) return;
    if (previous && (await previous())?.paper?.auto_print === true) return;
    const row = await this.storePrisma.withoutScope().store_settings.findFirst({
      where: { store_id: storeId },
      select: { settings: true },
    });
    const settings = row?.settings as { invoicing?: { pos?: { auto_emit?: unknown } } } | null;
    if (settings?.invoicing?.pos?.auto_emit === true) return;
    throw new VendixHttpException(
      ErrorCodes.PRINT_AUTO_PRINT_REQUIRES_AUTO_EMIT_001,
      'La factura electrónica POS solo puede imprimirse automáticamente si se emite automáticamente. Activa primero la emisión automática en mostrador en Configuración → Facturación e impuestos → Emisión.',
    );
  }

  /**
   * Normaliza y valida una `definition` COMPLETA de plantilla (biblioteca o
   * tienda): AJV, regiones del adapter, variables del catálogo y reglas
   * fiscales. Devuelve lo normalizado, que es lo único que se persiste.
   */
  private validateTemplateDefinition(
    formatType: print_format_type_enum,
    definition: Record<string, any>,
    options: DefinitionCheckOptions = {},
  ): Record<string, any> {
    // [print-editor-dsk] — Normalización + validación INCONDICIONAL. Las
    // plantillas de biblioteca son SIEMPRE una `definition` completa (no un
    // parche parcial como `overrides`), así que no hay caso "no-op vacío"
    // equivalente al de `updateStoreFormat`: un `definition` sin `paper`
    // debe fallar, no pasarse en silencio.
    const normalizedDefinition = normalizeTemplateDefinition(definition);

    const result = validatePrintFormatDefinition(normalizedDefinition);
    // On a library edit, a pattern the stored definition already broke never blocks.
    const errors = withoutStoredLegacyErrors(result.errors, normalizedDefinition, options.baselineDefinition);
    if (errors.length) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_CONFIG_VALIDATION_001,
        describeDefinitionErrors(errors),
        { errors },
      );
    }

    // [print-editor-dsk P7] — Per-format region allowlist, same gate as
    // `updateStoreFormat`. Templates are scoped to a single
    // `format_type`, so a wrong region means a future render will fall
    // back to the default for that region (silent regression). Better
    // to reject at create time.
    assertSectionsWithinAdapterRegions(
      formatType,
      normalizedDefinition,
      this.adapterRegistry,
      options.baselineDefinition,
    );

    if (!options.skipVariableValidation) {
      this.assertDefinitionVariables(formatType, normalizedDefinition, options.baselineDefinition);
    }

    const baseline = options.baselineDefinition;
    try {
      this.fiscalValidator.assertSaveCompliance(
        formatType,
        normalizedDefinition as PrintFormatDefinition,
      );
    } catch (error) {
      // A library template saved before a fiscal rule can still be edited, with
      // the same "no worse than what is stored" rule as a store format.
      if (!baseline || !(error instanceof VendixHttpException)) throw error;
      const next = normalizedDefinition as PrintFormatDefinition;
      if (!this.breaksOnlyStoredFiscalRules(formatType, next, baseline as PrintFormatDefinition)) throw error;
      return normalizedDefinition;
    }

    return normalizedDefinition;
  }

  /**
   * QUI-1199 (S9) — the same save gate as `validateTemplateDefinition` (AJV,
   * adapter regions, variable catalog, fiscal rules), reported instead of
   * thrown. «Diseñar con Vex» runs every proposal through it, so Vex can only
   * hand the editor a definition that saving would accept.
   */
  reviewTemplateDefinition(
    formatType: print_format_type_enum,
    definition: Record<string, any>,
    options: DefinitionCheckOptions = {},
  ): PrintDefinitionReview {
    try {
      return { ok: true, definition: this.validateTemplateDefinition(formatType, definition, options) };
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      const body = error.getResponse() as {
        message?: string;
        details?: { errors?: unknown; issues?: unknown; offending?: unknown };
      };
      const message = typeof body.message === 'string' ? body.message : 'La definición no es válida.';
      return {
        ok: false,
        error_code: error.errorCode,
        message,
        issues: definitionReviewIssues(message, body.details),
      };
    }
  }

  /**
   * QUI-1199 (D101) — the save gate for a draft of a STORE format, which
   * is stored as `overrides` and printed as `mergeDefinition(base, overrides)`:
   * that merge keeps every base section or column whose `id` the draft omits,
   * so a redesign that renames or drops blocks would print them twice. The
   * draft is validated as a template (AJV, regions, variables, fiscal rules),
   * the base blocks it omits are completed with `enabled: false` (what the
   * person would do by hand), and the MERGED result must pass AJV (columns sum
   * 100) and the fiscal rules too. Returns the completed definition, which is
   * what Vex proposes and the editor saves.
   */
  async reviewStoreFormatDraft(
    storeId: number,
    formatType: print_format_type_enum,
    definition: Record<string, any>,
    options: Pick<DefinitionCheckOptions, 'baselineDefinition'> = {},
  ): Promise<PrintDefinitionReview> {
    const draft = this.reviewTemplateDefinition(formatType, definition, options);
    if (!draft.ok) return draft;

    let base: PrintFormatDefinition;
    try {
      const config = await this.storePrisma.store_print_format_configs.findFirst({
        where: { store_id: storeId, format_type: formatType },
        select: { template_id: true },
      });
      base = await this.gateway.resolveBaseDefinition(storeId, formatType, config?.template_id);
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      const message = 'No se pudo resolver la plantilla base del formato para validar el diseño.';
      return { ok: false, error_code: error.errorCode, message, issues: [{ field: '', message }] };
    }

    const completed = completeOmittedBaseBlocks(base, draft.definition);
    const merged = this.reviewTemplateDefinition(formatType, this.gateway.mergeDefinition(base, completed), {
      skipVariableValidation: true,
      baselineDefinition: options.baselineDefinition
        ? (this.gateway.mergeDefinition(base, options.baselineDefinition) as Record<string, any>)
        : null,
    });
    return merged.ok ? { ok: true, definition: completed } : merged;
  }

  // ============================================
  // QUI-1199 · PLANTILLAS DE LA TIENDA (D5) Y EDICIÓN DE BIBLIOTECA (E-P16)
  // ============================================

  /**
   * QUI-1200 (S3, D4) · every gallery image a definition places must be an
   * image of THIS store (logically deleted ones included: what was saved
   * keeps printing). An id of another store, or one that does not exist,
   * never reaches the database: 422 with the ids, before anything is stored.
   */
  private async assertPrintImagesOwned(storeId: number, definition: unknown): Promise<void> {
    const ids = collectPrintImageMediaIds(definition);
    if (ids.length === 0) return;
    const rows = await this.storePrisma.store_app_media.findMany({
      where: { store_id: storeId, id: { in: ids }, kind: 'image' },
      select: { id: true },
    });
    const owned = new Set(rows.map((row) => row.id));
    const missing = ids.filter((id) => !owned.has(id));
    if (missing.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_CONFIG_VALIDATION_001,
        missing.length === 1
          ? 'Una imagen del formato no está en la galería de la tienda. Elige otra imagen.'
          : 'Algunas imágenes del formato no están en la galería de la tienda. Elige otras imágenes.',
        { media_ids: missing },
      );
    }
  }

  /**
   * Plantillas de organización que ve una tienda: las de la organización sin
   * dueño (biblioteca, como antes de QUI-1199) y las propias de la tienda.
   * Nunca las de otra tienda de la misma organización.
   */
  private visibleToStore(organizationId: number, storeId?: number): Prisma.print_templatesWhereInput {
    return {
      organization_id: organizationId,
      OR: [{ store_id: null }, ...(storeId ? [{ store_id: storeId }] : [])],
    };
  }

  /** Plantilla de tienda nueva (D5): de la tienda, no compartida. */
  async createStoreTemplate(
    storeId: number,
    organizationId: number,
    userId: number | null,
    dto: CreatePrintTemplateDto,
    options: DefinitionCheckOptions = {},
  ) {
    const formatType = dto.format_type as print_format_type_enum;
    const definition = this.validateTemplateDefinition(formatType, dto.definition, options);
    await this.assertAutoPrintAllowed(storeId, formatType, definition);
    await this.assertPrintImagesOwned(storeId, definition);
    const created = await this.storePrisma.withoutScope().print_templates.create({
      data: {
        organization_id: organizationId,
        store_id: storeId,
        created_by: userId,
        format_type: formatType,
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        definition: definition as Prisma.InputJsonValue,
        is_system: false,
        is_shared: false,
      },
    });
    await this.versions.record({
      channel: 'print',
      ref: printLibraryRef(created.id),
      after: printTemplateSnapshot(created),
      // Same first version as e-mail and WhatsApp: `original` «Creada».
      source: 'original',
      label: 'Creada',
    });
    return created;
  }

  /** 404 unless the template is visible to the store, like `getLibraryTemplate`; reads only its id. */
  async assertLibraryTemplateVisible(storeId: number, organizationId: number, templateId: number): Promise<void> {
    const template = await this.storePrisma.withoutScope().print_templates.findFirst({
      where: { id: templateId, OR: [{ is_system: true }, this.visibleToStore(organizationId, storeId)] },
      select: { id: true },
    });
    if (!template) throw new VendixHttpException(ErrorCodes.PRINT_TEMPLATE_NOT_FOUND_001);
  }

  /**
   * Plantilla de biblioteca o de tienda visible para la tienda, o 404.
   * `storeId` null (organization console): only system and organization templates are visible.
   */
  async getLibraryTemplate(storeId: number | null, organizationId: number, templateId: number) {
    const template = await this.storePrisma.withoutScope().print_templates.findFirst({
      where: {
        id: templateId,
        OR: [{ is_system: true }, this.visibleToStore(organizationId, storeId ?? undefined)],
      },
    });
    if (!template) throw new VendixHttpException(ErrorCodes.PRINT_TEMPLATE_NOT_FOUND_001);
    return template;
  }

  /**
   * Quien gestiona plantillas de la ORGANIZACIÓN (las ven y las
   * imprimen todas las tiendas): permiso de organización o superadministrador.
   * El permiso de tienda (`store:templates:manage`) solo alcanza a la tienda.
   */
  canManageOrganizationTemplates(): boolean {
    const context = RequestContextService.getContext();
    return !!context?.is_super_admin || (context?.permissions ?? []).includes('organization:settings:update');
  }

  /**
   * What a store-format save is compared against: what the store
   * printed before it, the assigned (or system) template merged with its
   * overrides. `null` without a saved row. Vex reviews its proposals against
   * the same reference.
   */
  async storedFormatBaseline(
    storeId: number,
    formatType: print_format_type_enum,
    existing?: { template_id: number | null; overrides: unknown } | null,
  ): Promise<Record<string, any> | null> {
    const row =
      existing === undefined
        ? await this.storePrisma.store_print_format_configs.findFirst({
            where: { store_id: storeId, format_type: formatType },
            select: { template_id: true, overrides: true },
          })
        : existing;
    if (!row) return null;
    try {
      const previousBase = await this.gateway.resolveBaseDefinition(storeId, formatType, row.template_id ?? null);
      return this.gateway.mergeDefinition(previousBase, (row.overrides ?? {}) as Record<string, any>) as Record<string, any>;
    } catch {
      // Without a resolvable base the raw overrides stay as the reference.
      return (row.overrides ?? null) as Record<string, any> | null;
    }
  }

  /**
   * Quién puede editar o borrar una plantilla (D5): nunca las de sistema; las
   * de la tienda, quien gestiona plantillas de la tienda; las de la
   * organización, solo quien tiene permiso de organización (haber sido
   * su autor con un permiso de tienda ya no basta, porque afecta a otras tiendas).
   */
  canEditLibraryTemplate(
    template: { is_system: boolean; store_id: number | null; created_by: number | null },
    storeId: number | null,
  ): boolean {
    if (template.is_system) return false;
    if (template.store_id !== null) return template.store_id === storeId;
    return this.canManageOrganizationTemplates();
  }

  /** A library template this store may change (D5); throws otherwise. Saving and Vex use it. */
  async getEditableLibraryTemplate(storeId: number | null, organizationId: number, templateId: number) {
    const template = await this.getLibraryTemplate(storeId, organizationId, templateId);
    if (template.is_system) {
      throw new VendixHttpException(ErrorCodes.PRINT_TEMPLATE_SYSTEM_PROTECTED_001);
    }
    if (!this.canEditLibraryTemplate(template, storeId)) {
      throw new VendixHttpException(ErrorCodes.PRINT_TEMPLATE_NOT_EDITABLE_001);
    }
    return template;
  }

  async updateLibraryTemplate(
    storeId: number,
    organizationId: number,
    templateId: number,
    dto: UpdatePrintTemplateDto,
    options: TemplateSaveOptions = {},
  ) {
    const current = await this.getEditableLibraryTemplate(storeId, organizationId, templateId);
    const definition =
      dto.definition !== undefined
        ? this.validateTemplateDefinition(current.format_type, dto.definition, {
            ...options,
            baselineDefinition: current.definition as Record<string, any> | null,
          })
        : undefined;
    if (definition !== undefined) {
      await this.assertAutoPrintAllowed(
        storeId,
        current.format_type,
        definition,
        async () => current.definition as Record<string, any> | null,
      );
    }
    if (definition !== undefined) {
      // QUI-1200 (D8): a gallery image belongs to one store; an organization
      // template (seen by every store) only takes the store logo.
      if (current.store_id === null) assertNoGalleryImages(definition);
      else await this.assertPrintImagesOwned(storeId, definition);
    }
    await this.versions.captureOriginal('print', printLibraryRef(current.id), printTemplateSnapshot(current));
    const updated = await this.storePrisma.withoutScope().print_templates.update({
      where: { id: current.id },
      data: {
        ...(dto.name !== undefined && { name: dto.name.trim() }),
        ...(dto.description !== undefined && { description: dto.description.trim() || null }),
        ...(definition !== undefined && { definition: definition as Prisma.InputJsonValue }),
        // Compartir solo aplica a plantillas de la organización (sin dueño).
        ...(dto.is_shared !== undefined && current.store_id === null && { is_shared: dto.is_shared }),
        updated_at: new Date(),
      },
    });
    await this.versions.record({
      channel: 'print',
      ref: printLibraryRef(current.id),
      before: printTemplateSnapshot(current),
      after: printTemplateSnapshot(updated),
      source: options.source,
      label: options.label,
    });
    return updated;
  }

  /** Borra una plantilla que nada usa (D7); si algo la usa, 409 con la lista. */
  async deleteLibraryTemplate(storeId: number, organizationId: number, templateId: number) {
    const current = await this.getEditableLibraryTemplate(storeId, organizationId, templateId);
    // r9 H11: the uses are counted with the row locked; a format assigned
    // meanwhile waits on it through its FK and then fails instead of falling
    // back to the system template in silence.
    await this.storePrisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (!(await lockTemplateRow(tx, 'print_templates', current.id, 'update'))) return;
      const uses = await this.usage.printTemplateUses(organizationId, [current.id], storeId);
      this.usage.assertNotInUse(uses.get(current.id));
      await tx.print_templates.delete({ where: { id: current.id } });
    });
    await this.versions.forget('print', printLibraryRef(current.id));
    return { id: current.id };
  }

  /** Copia como plantilla de la tienda (D5): sirve también para las de sistema. */
  async duplicateLibraryTemplate(
    storeId: number,
    organizationId: number,
    userId: number | null,
    templateId: number,
    options: Pick<TemplateSaveOptions, 'skipVariableValidation'> = {},
  ) {
    const source = await this.getLibraryTemplate(storeId, organizationId, templateId);
    return this.createStoreTemplate(
      storeId,
      organizationId,
      userId,
      {
        format_type: source.format_type as CreatePrintTemplateDto['format_type'],
        name: copyName(source.name),
        description: source.description ?? undefined,
        definition: source.definition as Record<string, any>,
      },
      // The copy is checked against its source: what the source
      // already had (an old section id, a ticket without its legend) copies.
      { ...options, baselineDefinition: source.definition as Record<string, any> },
    );
  }

  /** Lo que la tienda imprime hoy en ese formato, copiado a una plantilla propia. */
  async duplicateStoreFormat(
    storeId: number,
    organizationId: number,
    userId: number | null,
    formatType: print_format_type_enum,
    options: Pick<TemplateSaveOptions, 'skipVariableValidation'> = {},
  ) {
    // Copying what the store prints creates the copy, not the store's row (D108).
    const effective = await this.gateway.resolveEffectiveConfig(storeId, formatType, undefined, { seed: false });
    return this.createStoreTemplate(
      storeId,
      organizationId,
      userId,
      {
        format_type: formatType as CreatePrintTemplateDto['format_type'],
        name: copyName(FORMAT_TYPE_METADATA[formatType].name),
        definition: effective.definition as Record<string, any>,
      },
      { ...options, baselineDefinition: effective.definition as Record<string, any> },
    );
  }
}

/**
 * QUI-1199 (D101) · The base sections and columns a store-format draft
 * omits, added to it hidden (`enabled: false`) so `mergeDefinition` has nothing
 * left to bring back. Ids the draft already has are never touched.
 */
export function completeOmittedBaseBlocks(
  base: PrintFormatDefinition,
  draft: Record<string, any>,
): Record<string, any> {
  const completeById = <T extends { id: string; enabled: boolean }>(
    baseItems: T[] | undefined,
    draftItems: unknown,
  ): T[] | undefined => {
    if (!Array.isArray(draftItems)) return undefined;
    const present = new Set(draftItems.map((item) => (item as { id?: unknown })?.id));
    const omitted = (baseItems ?? []).filter((item) => !present.has(item.id));
    return [...(draftItems as T[]), ...omitted.map((item) => ({ ...item, enabled: false }))];
  };
  const sections = completeById(base.sections, draft.sections);
  const columns = completeById(base.columns, draft.columns);
  return {
    ...draft,
    ...(sections ? { sections } : {}),
    ...(columns ? { columns } : {}),
  };
}

/** `<nombre> (copia)` dentro del tope de la columna. */
function copyName(name: string): string {
  const suffix = ' (copia)';
  return `${name.slice(0, PRINT_TEMPLATE_NAME_MAX - suffix.length)}${suffix}`;
}

/**
 * QUI-1200 (D8) · an organization template is seen by every store of the
 * organization, and a gallery image is one store's: it can only place the
 * store logo (`source: store_logo`), which each store prints with its own.
 */
function assertNoGalleryImages(definition: unknown): void {
  if (collectPrintImageMediaIds(definition).length === 0) return;
  throw new VendixHttpException(
    ErrorCodes.PRINT_CONFIG_VALIDATION_001,
    'Las plantillas de la organización no pueden llevar imágenes de la galería de una tienda; usa el logo de la tienda o guárdala como plantilla de la tienda.',
  );
}
