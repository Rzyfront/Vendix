import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { SuppliersService } from '../../inventory/suppliers/suppliers.service';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { countryCodeOf } from '@common/utils/country-code.util';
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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const VALID_CATEGORIES = new Set(['goods', 'carrier', 'service']);
const CATEGORY_MAP: Record<string, 'goods' | 'carrier' | 'service'> = {
  goods: 'goods',
  bienes: 'goods',
  mercancia: 'goods',
  productos: 'goods',
  carrier: 'carrier',
  transportadora: 'carrier',
  transporte: 'carrier',
  logistica: 'carrier',
  service: 'service',
  servicios: 'service',
  servicio: 'service',
};
/** «Ahorros», «Cuenta de ahorros», «Cta. corriente». */
export function supplierBankType(value: string): 'savings' | 'checking' | null {
  const words = headerKey(value);
  const savings = /\b(savings|ahorros?)\b/.test(words);
  const checking = /\b(checking|corriente)\b/.test(words);
  return savings === checking ? null : savings ? 'savings' : 'checking';
}

/** «Activo», «Sí», «1», «VERDADERO», «Vigente». */
const ACTIVE_STATE = /^(activ[oa]|active|habilitad[oa]|vigente|si|yes|true|verdadero|1|s|y)$/;
/** «Inactivo», «No», «0», «FALSO»: a nadie se le compra ahí. */
const INACTIVE_EXACT = /^(inactiv[oa]|inactive|no activ[oa]|no|false|falso|0|n)$/;
/** Estados descriptivos de inactividad («Bloqueado por cartera», «Archivado», «Cancelado», «Vetado»). */
const INACTIVE_PREFIX = /^(inactiv[oa]|bloquead[oa]|retirad[oa]|suspendid[oa]|deshabilitad[oa]|desactivad[oa]|archivad[oa]|cancelad[oa]|vetad[oa])\b/;

/** Interpreta el estado del proveedor; `null` si el valor no se reconoce como activo ni inactivo. */
export function parseSupplierState(value: unknown): 'active' | 'inactive' | null {
  if (typeof value === 'boolean') return value ? 'active' : 'inactive';
  if (value === null || value === undefined) return null;
  const key = headerKey(String(value));
  if (!key) return null;
  if (INACTIVE_EXACT.test(key) || INACTIVE_PREFIX.test(key)) return 'inactive';
  if (ACTIVE_STATE.test(key)) return 'active';
  return null;
}

/**
 * Suppliers bulk import handler (F2).
 *
 * Delegates every create/update to `SuppliersService` so operating scope
 * (STORE vs ORGANIZATION), addresses, trigger events, and embeddings stay in
 * a single source of truth.
 */
@Injectable()
export class SuppliersBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'suppliers' as const;
  readonly defaultUploadType = 'suppliers' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/suppliers/apply';
  readonly requiredPermission = 'store:inventory:suppliers:create';

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly suppliersService: SuppliersService,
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
        message: `Faltan columnas obligatorias para proveedores: ${ctx.missing_required.map((g) => g.join(' o ')).join(', ')}.`,
      });
    }

    const existing = ctx.organization_id
      ? await this.prisma.withoutScope().suppliers.findMany({
          where: {
            organization_id: ctx.organization_id,
            OR: [{ store_id: null }, { store_id: ctx.store_id }],
          },
          select: { id: true, code: true, name: true },
        })
      : [];

    const existingByCode = new Map<string, { id: number; name: string }>();
    const existingCodes = new Set<string>();
    for (const s of existing) {
      if (s.code) {
        const key = s.code.trim().toLowerCase();
        existingByCode.set(key, { id: s.id, name: s.name });
        existingCodes.add(key);
      }
    }

    const parsed: Array<{ row_number: number; dto: Record<string, any> }> = [];
    const codeItems: Array<{ row_number: number; value: string }> = [];

    for (const row of ctx.raw_rows) {
      const m = row.mapped;
      const name = (m['name'] ?? '').trim();
      const code = (m['code'] ?? '').trim();

      const dto: Record<string, any> = { name, code };
      if (m['contact_person']) dto.contact_person = m['contact_person'].trim();
      if (m['email']) dto.email = m['email'].trim().toLowerCase();
      if (m['phone']) dto.phone = m['phone'].trim();
      if (m['mobile']) dto.mobile = m['mobile'].trim();
      if (m['website']) dto.website = m['website'].trim();
      if (m['tax_id']) dto.tax_id = m['tax_id'].trim();
      if (m['document_type']) {
        dto.document_type = m['document_type'].trim().toUpperCase();
      }
      if (m['verification_digit']) {
        dto.verification_digit = m['verification_digit'].trim();
      }
      if (m['tax_regime']) dto.tax_regime = m['tax_regime'].trim();
      if (m['person_type']) {
        const pt = headerKey(m['person_type']);
        dto.person_type =
          pt.includes('juridic') ? 'JURIDICA' : pt.includes('natural') ? 'NATURAL' : m['person_type'].trim().toUpperCase();
      }
      if (m['payment_terms']) dto.payment_terms = m['payment_terms'].trim();
      if (m['currency']) dto.currency = m['currency'].trim().toUpperCase();
      if (m['lead_time_days']) {
        const days = this.mapper.parseInteger(m['lead_time_days']);
        if (days !== null) dto.lead_time_days = days;
      }
      if (m['notes']) dto.notes = m['notes'].trim();
      if (m['state']) {
        const parsedState = parseSupplierState(m['state']);
        if (parsedState) {
          dto.state = parsedState;
        } else {
          allIssues.push({
            row: row.row_number,
            field: 'state',
            code: 'INVALID_SUPPLIER_STATE',
            severity: 'warning',
            message: `Estado «${m['state'].trim()}» no reconocido: usa «Activo» o «Inactivo» (sin corregirlo, un proveedor nuevo queda activo).`,
          });
        }
      }
      if (m['supplier_category']) {
        const cat = CATEGORY_MAP[headerKey(m['supplier_category'])];
        if (cat) dto.supplier_category = cat;
        else dto.supplier_category = m['supplier_category'].trim().toLowerCase();
      }
      if (m['bank_name']) dto.bank_name = m['bank_name'].trim();
      if (m['bank_account_number']) {
        dto.bank_account_number = m['bank_account_number'].trim();
      }
      if (m['bank_account_type']) {
        const bt = supplierBankType(m['bank_account_type']);
        if (bt) {
          dto.bank_account_type = bt;
        } else if (m['bank_account_type'].trim()) {
          allIssues.push({
            row: row.row_number,
            field: 'bank_account_type',
            code: 'INVALID_BANK_ACCOUNT_TYPE',
            severity: 'warning',
            message: `Tipo de cuenta «${m['bank_account_type'].trim()}» no reconocido: usa «Ahorros» o «Corriente» (sin corregirlo, el tipo de cuenta no se guarda).`,
          });
        }
      }

      if (m['address_line1'] || m['city']) {
        dto.address = {
          address_line1: (m['address_line1'] ?? '').trim(),
          address_line2: m['address_line2']?.trim() || undefined,
          city: (m['city'] ?? '').trim(),
          state_province: m['state_province']?.trim() || undefined,
          country_code: countryCodeOf(m['country_code']) ?? (m['country_code']?.trim().toUpperCase() || 'CO'),
          postal_code: m['postal_code']?.trim() || undefined,
        };
      }

      if (code) codeItems.push({ row_number: row.row_number, value: code });
      parsed.push({ row_number: row.row_number, dto });
    }

    const dupResolution = this.mapper.resolveDuplicates(
      codeItems,
      'code',
      ctx.input.uniqueness_rule,
      ctx.input.mode === 'create' ? existingCodes : new Set(),
    );

    if (
      dupResolution.groups.length > 0 &&
      ctx.input.uniqueness_rule === 'reject'
    ) {
      pendingDecisions.push(
        `Se detectaron ${dupResolution.groups.length} código(s) de proveedor repetidos en el archivo. Confirma si deseas aplicar sufijos correlativos (uniqueness_rule="suffix") o omitir duplicados (uniqueness_rule="skip").`,
      );
    }

    const preparedRows: BulkPreparedRow[] = [];

    for (const item of parsed) {
      const rowIssues: BulkImportRowIssue[] = [];
      let action: BulkPreparedRow['action'] = 'create';
      let existingId: number | undefined;

      if (dupResolution.resolvedByRow.has(item.row_number)) {
        const resolved = dupResolution.resolvedByRow.get(item.row_number)!;
        rowIssues.push({
          row: item.row_number,
          field: 'code',
          code: 'CODE_SUFFIX_APPLIED',
          severity: 'warning',
          message: `Código repetido "${item.dto.code}" ajustado a "${resolved}".`,
        });
        item.dto.code = resolved;
      } else if (dupResolution.skippedRows.has(item.row_number)) {
        action = 'skip';
        rowIssues.push({
          row: item.row_number,
          field: 'code',
          code: 'DUPLICATE_CODE_SKIPPED',
          severity: 'warning',
          message: `Código de proveedor duplicado "${item.dto.code}"; fila omitida.`,
        });
      } else if (dupResolution.rejectedRows.has(item.row_number)) {
        rowIssues.push({
          row: item.row_number,
          field: 'code',
          code: 'DUPLICATE_CODE',
          severity: 'error',
          message: `Código de proveedor "${item.dto.code}" repetido en el archivo.`,
        });
      }

      if (!item.dto.name) {
        rowIssues.push({
          row: item.row_number,
          field: 'name',
          code: 'NAME_REQUIRED',
          severity: 'error',
          message: 'Falta el nombre o razón social del proveedor.',
        });
      }
      if (!item.dto.code) {
        rowIssues.push({
          row: item.row_number,
          field: 'code',
          code: 'CODE_REQUIRED',
          severity: 'error',
          message: 'Falta el código único del proveedor (obligatorio).',
        });
      }
      if (item.dto.email && !EMAIL_RE.test(item.dto.email)) {
        rowIssues.push({
          row: item.row_number,
          field: 'email',
          code: 'INVALID_EMAIL',
          severity: 'error',
          message: `Correo inválido "${item.dto.email}".`,
        });
      }
      if (
        item.dto.verification_digit &&
        !/^\d$/.test(item.dto.verification_digit)
      ) {
        rowIssues.push({
          row: item.row_number,
          field: 'verification_digit',
          code: 'INVALID_DV',
          severity: 'error',
          message: 'El dígito de verificación (DV) debe ser un único dígito (0-9).',
        });
      }
      if (
        item.dto.supplier_category &&
        !VALID_CATEGORIES.has(item.dto.supplier_category)
      ) {
        rowIssues.push({
          row: item.row_number,
          field: 'supplier_category',
          code: 'INVALID_CATEGORY',
          severity: 'error',
          message: `Categoría inválida "${item.dto.supplier_category}". Valores permitidos: goods, carrier o service.`,
        });
      }
      if (
        item.dto.address &&
        (!item.dto.address.address_line1 || !item.dto.address.city)
      ) {
        rowIssues.push({
          row: item.row_number,
          field: 'address',
          code: 'INCOMPLETE_ADDRESS',
          severity: 'error',
          message: 'Si incluyes dirección del proveedor, debes indicar tanto dirección como ciudad.',
        });
      }

      const existingMatch = item.dto.code
        ? existingByCode.get(String(item.dto.code).toLowerCase())
        : undefined;
      if (existingMatch && action !== 'skip') {
        if (ctx.input.mode === 'create' && ctx.input.uniqueness_rule === 'reject') {
          rowIssues.push({
            row: item.row_number,
            field: 'code',
            code: 'CODE_ALREADY_EXISTS',
            severity: 'error',
            message: `Ya existe un proveedor con el código "${item.dto.code}" ("${existingMatch.name}").`,
          });
        } else if (
          ctx.input.mode === 'create' &&
          ctx.input.uniqueness_rule === 'skip'
        ) {
          action = 'skip';
          rowIssues.push({
            row: item.row_number,
            field: 'code',
            code: 'CODE_EXISTS_SKIPPED',
            severity: 'warning',
            message: `El proveedor "${item.dto.code}" ya existe; fila omitida.`,
          });
        } else {
          action = 'update';
          existingId = existingMatch.id;
        }
      } else if (!existingMatch && ctx.input.mode === 'update') {
        rowIssues.push({
          row: item.row_number,
          field: 'code',
          code: 'SUPPLIER_NOT_FOUND',
          severity: 'error',
          message: `No existe un proveedor con código "${item.dto.code}" para actualizar.`,
        });
      }

      if (rowIssues.some((i) => i.severity === 'error')) {
        action = 'error';
      }

      allIssues.push(...rowIssues);
      preparedRows.push({
        row_number: item.row_number,
        data: item.dto,
        action,
        existing_id: existingId,
        issues: rowIssues,
      });
    }

    return {
      rows: preparedRows,
      issues: allIssues,
      duplicates: dupResolution.groups,
      pending_decisions: pendingDecisions,
    };
  }

  async applyPage(
    _session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    _options: BulkImportApplyOptions,
  ): Promise<BulkImportApplyRowResult[]> {
    const out: BulkImportApplyRowResult[] = [];

    for (const row of rows) {
      try {
        if (row.action === 'update' && row.existing_id) {
          const updated = await this.suppliersService.update(
            row.existing_id,
            row.data as any,
          );
          out.push({
            row: row.row_number,
            status: 'updated',
            id: updated?.id ?? row.existing_id,
            label: String(row.data.name ?? ''),
          });
        } else {
          const created = await this.suppliersService.create(row.data as any);
          out.push({
            row: row.row_number,
            status: 'created',
            id: created?.id,
            label: String(row.data.name ?? ''),
          });
        }
      } catch (err: any) {
        out.push({
          row: row.row_number,
          status: 'failed',
          label: String(row.data.name ?? ''),
          message:
            err?.response?.message ??
            err?.message ??
            'No se pudo guardar el proveedor.',
        });
      }
    }

    return out;
  }
}
