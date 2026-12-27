import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ProductsService } from '../../products/products.service';
import { ServicePlansService } from '../../reservations/service-plans/service-plans.service';
import { ServiceStationsService } from '../../service-stations/service-stations.service';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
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

export const VALID_STATION_TYPES = new Set([
  'carro',
  'moto',
  'peluqueria',
  'barberia',
  'salon_belleza',
  'general',
  'celular',
  'cava',
  'cancha',
  'sala',
  'finca',
]);

export const VALID_DEPARTURE_MODES = new Set(['fixed', 'on_demand', 'both']);
export const VALID_DEPOSIT_POLICIES = new Set(['none', 'optional', 'required']);
export const VALID_PREPAY_MODES = new Set(['none', 'full', 'partial']);
export const VALID_DURATION_MODES = new Set(['fixed', 'free']);

/** Row result of this writer: the shared shape plus the additive collateral. */
export interface ServicesApplyRowResult extends BulkImportApplyRowResult {
  /**
   * Present only on plan rows (`created` or `updated`) whose departure the
   * writer created: the id lets the universal importer undo it.
   */
  collateral?: { departure_id: number };
}

/**
 * Services bulk import handler (F2): supports both Service Plans (`products` with
 * `product_type='service'`, `service_pricing_type='package'` + optional departures)
 * and Service Stations (`ServiceStationsService.create`/`update`).
 *
 * Routes each kind to its exact permission-gated apply endpoint:
 * - plans    -> `store/bulk-import/services/apply`         (`store:products:create`)
 * - stations -> `store/bulk-import/service-stations/apply` (`store:reservations:update`)
 */
@Injectable()
export class ServicesBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'services' as const;
  readonly defaultUploadType = 'services' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/services/apply';
  readonly requiredPermission = 'store:products:create';

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly productsService: ProductsService,
    private readonly servicePlansService: ServicePlansService,
    private readonly serviceStationsService: ServiceStationsService,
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
        message: `Faltan columnas obligatorias: ${ctx.missing_required.map((g) => g.join(' o ')).join(', ')}.`,
      });
    }

    const kind = this.detectBatchKind(ctx);
    if (kind === 'mixed') {
      allIssues.push({
        row: 1,
        code: 'MIXED_SERVICE_KINDS',
        severity: 'error',
        message:
          'El archivo mezcla planes de servicio y estaciones de servicio. Sepáralos o especifica service_kind="plan" o service_kind="station" porque usan permisos distintos.',
      });
      return {
        rows: ctx.raw_rows.map((r) => ({
          row_number: r.row_number,
          data: r.mapped,
          action: 'error',
          issues: allIssues,
        })),
        issues: allIssues,
        duplicates: [],
        pending_decisions: [
          'Indica si deseas importar planes de servicio (service_kind="plan") o estaciones de servicio (service_kind="station").',
        ],
      };
    }

    if (kind === 'station') {
      return this.dryRunStations(ctx, allIssues, pendingDecisions);
    }
    return this.dryRunPlans(ctx, allIssues, pendingDecisions);
  }

  async applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    _options: BulkImportApplyOptions,
  ): Promise<ServicesApplyRowResult[]> {
    const kind = session.handler_meta?.service_kind === 'station' ? 'station' : 'plan';
    const out: ServicesApplyRowResult[] = [];

    for (const row of rows) {
      const d = row.data as Record<string, any>;
      try {
        if (kind === 'station') {
          if (row.action === 'update' && row.existing_id) {
            const updated = await this.serviceStationsService.update(
              row.existing_id,
              d as any,
            );
            out.push({
              row: row.row_number,
              status: 'updated',
              id: updated?.id ?? row.existing_id,
              label: d.name,
            });
          } else {
            const created = await this.serviceStationsService.create(d as any);
            out.push({
              row: row.row_number,
              status: 'created',
              id: created?.id,
              label: d.name,
            });
          }
        } else {
          // Service plan (product_type='service', service_pricing_type='package')
          const { departure, ...productDto } = d;
          let productId: number;
          let status: 'created' | 'updated' = 'created';

          if (row.action === 'update' && row.existing_id) {
            await this.productsService.update(row.existing_id, productDto as any);
            productId = row.existing_id;
            status = 'updated';
          } else {
            const created = await this.productsService.create(productDto as any);
            productId = created.id;
          }

          let departureId: number | undefined;
          if (departure) {
            const createdDeparture =
              await this.servicePlansService.createDeparture(
                productId,
                departure,
              );
            departureId = createdDeparture?.id;
          }

          out.push({
            row: row.row_number,
            status,
            id: productId,
            label: d.name,
            ...(departureId !== undefined
              ? { collateral: { departure_id: departureId } }
              : {}),
          });
        }
      } catch (err: any) {
        out.push({
          row: row.row_number,
          status: 'failed',
          label: String(d.name ?? ''),
          message:
            err?.response?.message ??
            err?.message ??
            'No se pudo guardar el servicio.',
        });
      }
    }

    return out;
  }

  private detectBatchKind(
    ctx: BulkImportDryRunContext,
  ): 'plan' | 'station' | 'mixed' {
    if (ctx.input.service_kind === 'plan') return 'plan';
    if (ctx.input.service_kind === 'station') return 'station';

    const mappedFields = new Set(ctx.mapped_columns.map((m) => m.field));
    const hasStationCols =
      mappedFields.has('station_type') ||
      mappedFields.has('intake_template_id') ||
      mappedFields.has('intake_template_name') ||
      mappedFields.has('rental_block_minutes') ||
      mappedFields.has('rental_block_price') ||
      mappedFields.has('deposit_policy');
    const hasPlanCols =
      mappedFields.has('plan_duration_days') ||
      mappedFields.has('plan_duration_nights') ||
      mappedFields.has('plan_departure_mode') ||
      mappedFields.has('plan_min_pax') ||
      mappedFields.has('departure_date');

    let sawPlan = false;
    let sawStation = false;
    for (const r of ctx.raw_rows) {
      const rawKind = r.mapped['record_kind']
        ? headerKey(r.mapped['record_kind'])
        : '';
      if (!rawKind) continue;
      if (rawKind.includes('estacion') || rawKind.includes('station')) {
        sawStation = true;
      } else if (rawKind.includes('plan') || rawKind.includes('paquete')) {
        sawPlan = true;
      }
    }

    if ((sawPlan && sawStation) || (hasPlanCols && hasStationCols)) {
      return 'mixed';
    }
    if (sawStation || hasStationCols) return 'station';
    return 'plan';
  }

  private async dryRunPlans(
    ctx: BulkImportDryRunContext,
    allIssues: BulkImportRowIssue[],
    pendingDecisions: string[],
  ): Promise<BulkImportHandlerDryRunOutput> {
    const existing = await this.prisma.products.findMany({
      where: { product_type: 'service', state: { not: 'archived' } },
      select: { id: true, name: true, sku: true },
    });
    const bySku = new Map<string, number>();
    const byName = new Map<string, number>();
    for (const p of existing) {
      if (p.sku) bySku.set(p.sku.trim().toLowerCase(), p.id);
      byName.set(p.name.trim().toLowerCase(), p.id);
    }

    const nameItems = ctx.raw_rows
      .filter((r) => !!r.mapped['name'])
      .map((r) => ({ row_number: r.row_number, value: r.mapped['name'] }));
    const dupResolution = this.mapper.resolveDuplicates(
      nameItems,
      'name',
      ctx.input.uniqueness_rule === 'suffix' ? 'skip' : ctx.input.uniqueness_rule,
    );

    const todayIso = new Date().toISOString().slice(0, 10);
    const preparedRows: BulkPreparedRow[] = [];

    for (const row of ctx.raw_rows) {
      const m = row.mapped;
      const rowIssues: BulkImportRowIssue[] = [];
      let action: BulkPreparedRow['action'] = 'create';

      const name = (m['name'] ?? '').trim();
      const sku = m['sku']?.trim() || undefined;
      const basePrice = this.mapper.parseMoney(m['base_price']);
      const durationDays = m['plan_duration_days']
        ? this.mapper.parseInteger(m['plan_duration_days'])
        : null;
      const durationNights = m['plan_duration_nights']
        ? this.mapper.parseInteger(m['plan_duration_nights'])
        : null;
      const minPax = m['plan_min_pax']
        ? this.mapper.parseInteger(m['plan_min_pax'])
        : null;
      const maxPax = m['plan_max_pax']
        ? this.mapper.parseInteger(m['plan_max_pax'])
        : null;
      const depModeRaw = m['plan_departure_mode']
        ? headerKey(m['plan_departure_mode'])
        : '';
      const depMode =
        depModeRaw === 'fija' || depModeRaw === 'fixed'
          ? 'fixed'
          : depModeRaw.includes('demanda') || depModeRaw === 'on_demand'
            ? 'on_demand'
            : depModeRaw === 'ambas' || depModeRaw === 'both'
              ? 'both'
              : depModeRaw || undefined;

      if (!name) {
        rowIssues.push({
          row: row.row_number,
          field: 'name',
          code: 'NAME_REQUIRED',
          severity: 'error',
          message: 'Falta el nombre del plan de servicio.',
        });
      }
      if (basePrice === null || basePrice < 0) {
        rowIssues.push({
          row: row.row_number,
          field: 'base_price',
          code: 'INVALID_PRICE',
          severity: 'error',
          message: 'El precio del servicio es obligatorio y debe ser >= 0.',
        });
      }
      if (durationDays !== null && durationDays < 1) {
        rowIssues.push({
          row: row.row_number,
          field: 'plan_duration_days',
          code: 'INVALID_DURATION_DAYS',
          severity: 'error',
          message: 'La duración en días debe ser al menos 1.',
        });
      }
      if (depMode && !VALID_DEPARTURE_MODES.has(depMode)) {
        rowIssues.push({
          row: row.row_number,
          field: 'plan_departure_mode',
          code: 'INVALID_DEPARTURE_MODE',
          severity: 'error',
          message: `Modo de salida inválido "${m['plan_departure_mode']}". Usa fixed, on_demand o both.`,
        });
      }
      if (minPax !== null && maxPax !== null && minPax > maxPax) {
        rowIssues.push({
          row: row.row_number,
          field: 'plan_min_pax',
          code: 'SERVICE_PLAN_003',
          severity: 'error',
          message: 'El mínimo de personas no puede superar el máximo.',
        });
      }

      let departure: { departure_date: string; capacity: number } | undefined;
      if (m['departure_date']) {
        const iso = this.mapper.parseIsoDate(m['departure_date']);
        const cap = m['departure_capacity']
          ? this.mapper.parseInteger(m['departure_capacity'])
          : 10;
        if (!iso || iso < todayIso) {
          rowIssues.push({
            row: row.row_number,
            field: 'departure_date',
            code: 'INVALID_DEPARTURE_DATE',
            severity: 'error',
            message: 'La fecha de salida debe ser YYYY-MM-DD y no estar en el pasado.',
          });
        } else if (cap === null || cap < 1 || cap > 9999) {
          rowIssues.push({
            row: row.row_number,
            field: 'departure_capacity',
            code: 'INVALID_DEPARTURE_CAPACITY',
            severity: 'error',
            message: 'El cupo de salida debe estar entre 1 y 9999.',
          });
        } else {
          departure = { departure_date: iso, capacity: cap };
        }
      }

      if (dupResolution.skippedRows.has(row.row_number)) {
        action = 'skip';
      } else if (dupResolution.rejectedRows.has(row.row_number)) {
        rowIssues.push({
          row: row.row_number,
          field: 'name',
          code: 'DUPLICATE_PLAN_NAME',
          severity: 'error',
          message: `El plan "${name}" está repetido en el archivo.`,
        });
      }

      const existingId =
        (sku ? bySku.get(sku.toLowerCase()) : undefined) ??
        (name ? byName.get(name.toLowerCase()) : undefined);
      if (existingId && action !== 'skip') {
        if (ctx.input.mode === 'create' && ctx.input.uniqueness_rule === 'reject') {
          rowIssues.push({
            row: row.row_number,
            field: 'name',
            code: 'SERVICE_ALREADY_EXISTS',
            severity: 'error',
            message: `Ya existe un servicio llamado "${name}". Usa mode="upsert" o uniqueness_rule="skip".`,
          });
        } else if (
          ctx.input.mode === 'create' &&
          ctx.input.uniqueness_rule === 'skip'
        ) {
          action = 'skip';
        } else {
          action = 'update';
        }
      }

      if (rowIssues.some((i) => i.severity === 'error')) {
        action = 'error';
      }

      // An update sends only what the row brings; the plan defaults below are
      // for new services and must not overwrite an existing service's setup.
      const dto: Record<string, unknown> = {
        name,
        base_price: basePrice ?? 0,
      };
      if (action !== 'update') {
        dto.product_type = 'service';
        dto.service_pricing_type = 'package';
        dto.track_inventory = false;
      }
      if (sku) dto.sku = sku;
      if (m['description']) dto.description = m['description'].trim();
      if (durationDays !== null) dto.plan_duration_days = durationDays;
      if (durationNights !== null) dto.plan_duration_nights = durationNights;
      if (depMode) dto.plan_departure_mode = depMode;
      if (minPax !== null) dto.plan_min_pax = minPax;
      if (maxPax !== null) dto.plan_max_pax = maxPax;
      if (m['plan_includes']) dto.plan_includes = m['plan_includes'].trim();
      if (m['plan_excludes']) dto.plan_excludes = m['plan_excludes'].trim();
      if (m['plan_recommendations']) {
        dto.plan_recommendations = m['plan_recommendations'].trim();
      }
      if (departure) dto.departure = departure;

      allIssues.push(...rowIssues);
      preparedRows.push({
        row_number: row.row_number,
        data: dto,
        action,
        existing_id: existingId,
        issues: rowIssues,
      });
    }

    return {
      upload_type: 'services',
      apply_endpoint: 'store/bulk-import/services/apply',
      rows: preparedRows,
      issues: allIssues,
      duplicates: dupResolution.groups,
      pending_decisions: pendingDecisions,
      handler_meta: { service_kind: 'plan' },
    };
  }

  private async dryRunStations(
    ctx: BulkImportDryRunContext,
    allIssues: BulkImportRowIssue[],
    pendingDecisions: string[],
  ): Promise<BulkImportHandlerDryRunOutput> {
    const [existingStations, templates] = await Promise.all([
      this.prisma.service_stations.findMany({
        select: { id: true, name: true },
      }),
      this.prisma.data_collection_templates.findMany({
        where: { status: { not: 'archived' } },
        select: { id: true, name: true },
      }),
    ]);

    const stationByName = new Map<string, number>();
    for (const s of existingStations) {
      stationByName.set(s.name.trim().toLowerCase(), s.id);
    }

    const templateById = new Map<number, string>();
    const templateByName = new Map<string, number>();
    for (const t of templates) {
      templateById.set(t.id, t.name);
      templateByName.set(t.name.trim().toLowerCase(), t.id);
    }
    const soleTemplateId = templates.length === 1 ? templates[0].id : null;

    const nameItems = ctx.raw_rows
      .filter((r) => !!r.mapped['name'])
      .map((r) => ({ row_number: r.row_number, value: r.mapped['name'] }));
    const dupResolution = this.mapper.resolveDuplicates(
      nameItems,
      'name',
      ctx.input.uniqueness_rule === 'suffix' ? 'skip' : ctx.input.uniqueness_rule,
    );

    const preparedRows: BulkPreparedRow[] = [];

    for (const row of ctx.raw_rows) {
      const m = row.mapped;
      const rowIssues: BulkImportRowIssue[] = [];
      let action: BulkPreparedRow['action'] = 'create';

      const name = (m['name'] ?? '').trim();
      const stationType = m['station_type']
        ? headerKey(m['station_type']).replace(/\s+/g, '_')
        : 'general';
      const rentalMins = m['rental_block_minutes']
        ? this.mapper.parseInteger(m['rental_block_minutes'])
        : null;
      const rentalPrice = m['rental_block_price']
        ? this.mapper.parseMoney(m['rental_block_price'])
        : null;
      const targetMinutes = m['target_minutes']
        ? this.mapper.parseInteger(m['target_minutes'])
        : null;
      const depositPolicy = m['deposit_policy']
        ? headerKey(m['deposit_policy'])
        : undefined;
      const depositAmount = m['deposit_amount']
        ? this.mapper.parseMoney(m['deposit_amount'])
        : null;
      const prepayMode = m['booking_prepay_mode']
        ? headerKey(m['booking_prepay_mode'])
        : undefined;
      const durationMode = m['booking_duration_mode']
        ? headerKey(m['booking_duration_mode'])
        : undefined;

      // Resolve required intake_template_id without guessing when ambiguous
      let intakeTemplateId: number | null = null;
      if (m['intake_template_id']) {
        const parsedId = this.mapper.parseInteger(m['intake_template_id']);
        if (parsedId && templateById.has(parsedId)) {
          intakeTemplateId = parsedId;
        } else {
          rowIssues.push({
            row: row.row_number,
            field: 'intake_template_id',
            code: 'DCOL_FIND_001',
            severity: 'error',
            message: `La plantilla de recepción ID "${m['intake_template_id']}" no existe o está archivada.`,
          });
        }
      } else if (m['intake_template_name']) {
        const found = templateByName.get(
          m['intake_template_name'].trim().toLowerCase(),
        );
        if (found) {
          intakeTemplateId = found;
        } else {
          rowIssues.push({
            row: row.row_number,
            field: 'intake_template_name',
            code: 'DCOL_FIND_001',
            severity: 'error',
            message: `No existe la plantilla de recepción "${m['intake_template_name']}". Disponibles: ${templates.map((t) => t.name).join(', ') || 'ninguna'}.`,
          });
        }
      } else if (soleTemplateId !== null) {
        intakeTemplateId = soleTemplateId;
      } else {
        rowIssues.push({
          row: row.row_number,
          field: 'intake_template_id',
          code: 'INTAKE_TEMPLATE_REQUIRED',
          severity: 'error',
          message:
            templates.length === 0
              ? 'Toda estación requiere una plantilla de recepción activa y esta tienda aún no tiene ninguna.'
              : `Indica la plantilla de recepción en cada fila. Plantillas disponibles: ${templates.map((t) => `${t.name} (id ${t.id})`).join(', ')}.`,
        });
      }

      if (!name || name.length > 120) {
        rowIssues.push({
          row: row.row_number,
          field: 'name',
          code: 'NAME_REQUIRED',
          severity: 'error',
          message: 'El nombre de la estación es obligatorio (1 a 120 caracteres).',
        });
      }
      if (!VALID_STATION_TYPES.has(stationType)) {
        rowIssues.push({
          row: row.row_number,
          field: 'station_type',
          code: 'INVALID_STATION_TYPE',
          severity: 'error',
          message: `Tipo de estación inválido "${m['station_type']}". Permitidos: ${Array.from(VALID_STATION_TYPES).join(', ')}.`,
        });
      }
      if ((rentalMins !== null) !== (rentalPrice !== null)) {
        rowIssues.push({
          row: row.row_number,
          field: 'rental_block_minutes',
          code: 'RENTAL_BLOCK_PAIR_REQUIRED',
          severity: 'error',
          message:
            'rental_block_minutes y rental_block_price deben enviarse juntos o ambos vacíos.',
        });
      }
      if (depositPolicy && !VALID_DEPOSIT_POLICIES.has(depositPolicy)) {
        rowIssues.push({
          row: row.row_number,
          field: 'deposit_policy',
          code: 'INVALID_DEPOSIT_POLICY',
          severity: 'error',
          message: 'Política de anticipo inválida (none, optional o required).',
        });
      }
      if (
        depositPolicy &&
        depositPolicy !== 'none' &&
        (depositAmount === null || depositAmount <= 0)
      ) {
        rowIssues.push({
          row: row.row_number,
          field: 'deposit_amount',
          code: 'DEPOSIT_AMOUNT_REQUIRED',
          severity: 'error',
          message: 'Si la política de anticipo es optional o required, indica deposit_amount > 0.',
        });
      }
      if (prepayMode && !VALID_PREPAY_MODES.has(prepayMode)) {
        rowIssues.push({
          row: row.row_number,
          field: 'booking_prepay_mode',
          code: 'INVALID_PREPAY_MODE',
          severity: 'error',
          message: 'Modo de prepago inválido (none, full o partial).',
        });
      }
      if (durationMode && !VALID_DURATION_MODES.has(durationMode)) {
        rowIssues.push({
          row: row.row_number,
          field: 'booking_duration_mode',
          code: 'INVALID_DURATION_MODE',
          severity: 'error',
          message: 'Modo de duración inválido (fixed o free).',
        });
      }

      if (dupResolution.skippedRows.has(row.row_number)) {
        action = 'skip';
      } else if (dupResolution.rejectedRows.has(row.row_number)) {
        rowIssues.push({
          row: row.row_number,
          field: 'name',
          code: 'DUPLICATE_STATION_NAME',
          severity: 'error',
          message: `El nombre de estación "${name}" está repetido en el archivo.`,
        });
      }

      const existingId = name ? stationByName.get(name.toLowerCase()) : undefined;
      if (existingId && action !== 'skip') {
        if (ctx.input.mode === 'create' && ctx.input.uniqueness_rule === 'reject') {
          rowIssues.push({
            row: row.row_number,
            field: 'name',
            code: 'STATION_ALREADY_EXISTS',
            severity: 'error',
            message: `Ya existe una estación llamada "${name}". Usa mode="upsert" o uniqueness_rule="skip".`,
          });
        } else if (
          ctx.input.mode === 'create' &&
          ctx.input.uniqueness_rule === 'skip'
        ) {
          action = 'skip';
        } else {
          action = 'update';
        }
      }

      if (rowIssues.some((i) => i.severity === 'error')) {
        action = 'error';
      }

      const dto: Record<string, unknown> = {
        name,
        station_type: stationType,
        capacity: 1,
        intake_template_id: intakeTemplateId,
      };
      if (m['status']) {
        dto.status =
          headerKey(m['status']) === 'inactivo' ||
          headerKey(m['status']) === 'inactive'
            ? 'inactive'
            : 'active';
      }
      if (m['track_time']) {
        dto.track_time = this.mapper.parseBoolean(m['track_time']) ?? false;
      }
      if (targetMinutes !== null) dto.target_minutes = targetMinutes;
      if (rentalMins !== null && rentalPrice !== null) {
        dto.rental_block_minutes = rentalMins;
        dto.rental_block_price = rentalPrice;
      }
      if (depositPolicy) dto.deposit_policy = depositPolicy;
      if (depositAmount !== null) dto.deposit_amount = depositAmount;
      if (prepayMode) dto.booking_prepay_mode = prepayMode;
      if (durationMode) dto.booking_duration_mode = durationMode;

      allIssues.push(...rowIssues);
      preparedRows.push({
        row_number: row.row_number,
        data: dto,
        action,
        existing_id: existingId,
        issues: rowIssues,
      });
    }

    return {
      upload_type: 'service_stations',
      apply_endpoint: 'store/bulk-import/service-stations/apply',
      rows: preparedRows,
      issues: allIssues,
      duplicates: dupResolution.groups,
      pending_decisions: pendingDecisions,
      handler_meta: { service_kind: 'station' },
    };
  }
}
