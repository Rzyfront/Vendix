import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { user_state_enum } from '@prisma/client';
import { CustomersBulkService } from '../../customers/customers-bulk.service';
import { BulkCustomerItemDto } from '../../customers/dto/bulk-customer.dto';
import { countryCodeOf } from '@common/utils/country-code.util';
import { validateBulkRow } from '@common/validators/bulk-validation.util';
import { DOCUMENT_TYPE_CODES } from '@common/constants/document-types';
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
import { failedApplyResults } from '../services/bulk-import-apply-failure';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';
import { ODD_NAME_CODE, oddNameWarning, splitNamesFirst } from '../services/surnames-first';

const VALID_DOC_TYPES = new Set<string>(DOCUMENT_TYPE_CODES);

@Injectable()
export class CustomersBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'customers' as const;
  readonly defaultUploadType = 'customers' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/customers/apply';
  readonly requiredPermission = 'store:customers:create';

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly customersBulk: CustomersBulkService,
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

    // Same rules as the writer (QUI-1265): the email is unique in the
    // organization; the document, among the active customers of this store.
    const existingUsers = ctx.organization_id
      ? await this.prisma.withoutScope().users.findMany({
          where: { organization_id: ctx.organization_id },
          select: { email: true },
        })
      : [];
    const storeCustomers = ctx.organization_id
      ? await this.prisma.withoutScope().users.findMany({
          where: {
            organization_id: ctx.organization_id,
            state: { not: user_state_enum.archived },
            document_number: { not: null },
            user_roles: { some: { roles: { name: 'customer' } } },
            store_users: { some: { store_id: ctx.store_id } },
          },
          select: { document_type: true, document_number: true },
        })
      : [];

    const existingEmails = new Set<string>();
    const existingDocs = new Set<string>();
    for (const u of existingUsers) {
      if (u.email) existingEmails.add(u.email.trim().toLowerCase());
    }
    for (const u of storeCustomers) {
      if (u.document_number) {
        existingDocs.add(
          `${(u.document_type || 'CC').toUpperCase()}:${u.document_number.trim().toLowerCase()}`,
        );
      }
    }

    // Track in-file duplicates by document_number and email
    const docItems: Array<{ row_number: number; value: string }> = [];
    const parsedItems: Array<{ row_number: number; dto: Record<string, any> }> =
      [];

    for (const row of ctx.raw_rows) {
      const m = row.mapped;
      const { firstName, lastName } = this.splitName(
        m['first_name'],
        m['last_name'],
        m['full_name'],
        m['legal_name'],
      );
      const oddName = oddNameWarning(m);
      if (oddName) allIssues.push({ row: row.row_number, field: 'full_name', code: ODD_NAME_CODE, severity: 'warning', message: oddName });
      const rawDocType = (m['document_type'] || '').trim().toUpperCase();
      const rawPersonType = (m['person_type'] || '').trim().toUpperCase();
      const personType =
        rawPersonType === 'JURIDICA' ||
        rawPersonType === 'JURÍDICA' ||
        rawDocType === 'NIT'
          ? 'JURIDICA'
          : rawPersonType === 'NATURAL'
            ? 'NATURAL'
            : undefined;
      const docType = rawDocType
        ? VALID_DOC_TYPES.has(rawDocType)
          ? rawDocType
          : rawDocType
        : m['document_number']
          ? personType === 'JURIDICA'
            ? 'NIT'
            : 'CC'
          : undefined;

      const dto: Record<string, any> = {
        row_number: row.row_number,
        first_name: firstName,
        last_name: lastName,
      };
      if (m['email']) dto.email = m['email'].trim().toLowerCase();
      if (m['document_number']) dto.document_number = m['document_number'].trim();
      if (docType) dto.document_type = docType;
      if (m['phone']) dto.phone = m['phone'].trim();
      if (personType) dto.person_type = personType;
      if (m['legal_name']) dto.legal_name = m['legal_name'].trim();
      if (m['verification_digit']) {
        dto.verification_digit = m['verification_digit'].trim();
      }
      if (m['location_name']) dto.location_name = m['location_name'].trim();
      if (m['address_line_1']) dto.address_line_1 = m['address_line_1'].trim();
      if (m['address_line_2']) dto.address_line_2 = m['address_line_2'].trim();
      if (m['city']) dto.city = m['city'].trim();
      if (m['state']) dto.state = m['state'].trim();
      if (m['municipality_code']) {
        dto.municipality_code = m['municipality_code'].trim();
      }
      if (m['country']) dto.country = countryCodeOf(m['country']) ?? m['country'].trim();

      if (dto.document_number) {
        docItems.push({
          row_number: row.row_number,
          value: `${dto.document_type || 'CC'}:${dto.document_number}`,
        });
      }

      parsedItems.push({ row_number: row.row_number, dto });
    }

    const dupResolution = this.mapper.resolveDuplicates(
      docItems,
      'document_number',
      ctx.input.uniqueness_rule === 'suffix' ? 'skip' : ctx.input.uniqueness_rule,
    );
    if (
      dupResolution.groups.length > 0 &&
      ctx.input.uniqueness_rule === 'reject'
    ) {
      pendingDecisions.push(
        `Se detectaron ${dupResolution.groups.length} documento(s) repetidos en el archivo de clientes. Confirma si deseas omitir filas duplicadas (uniqueness_rule="skip").`,
      );
    }

    const seenEmailsInFile = new Set<string>();
    const preparedRows: BulkPreparedRow[] = [];

    for (const item of parsedItems) {
      const rowIssues: BulkImportRowIssue[] = [];
      let action: BulkPreparedRow['action'] = 'create';

      // Reuse the exact BulkCustomerItemDto validator from CustomersBulkService
      const checked = await validateBulkRow(BulkCustomerItemDto, item.dto);
      if (checked.errors.length > 0) {
        for (const err of checked.errors) {
          rowIssues.push({
            row: item.row_number,
            field: err.field,
            code: err.code || 'VALIDATION_ERROR',
            severity: 'error',
            message: err.message,
            suggestion: err.suggestion,
          });
        }
      }

      if (dupResolution.skippedRows.has(item.row_number)) {
        action = 'skip';
        rowIssues.push({
          row: item.row_number,
          field: 'document_number',
          code: 'DUPLICATE_DOCUMENT_SKIPPED',
          severity: 'warning',
          message: `Documento duplicado "${item.dto.document_number}" omitido.`,
        });
      } else if (dupResolution.rejectedRows.has(item.row_number)) {
        rowIssues.push({
          row: item.row_number,
          field: 'document_number',
          code: 'DUPLICATE_DOCUMENT',
          severity: 'error',
          message: `Documento "${item.dto.document_number}" repetido en el archivo.`,
        });
      }

      const email = item.dto.email as string | undefined;
      if (email) {
        if (seenEmailsInFile.has(email)) {
          if (ctx.input.uniqueness_rule === 'skip') {
            action = 'skip';
            rowIssues.push({
              row: item.row_number,
              field: 'email',
              code: 'DUPLICATE_EMAIL_SKIPPED',
              severity: 'warning',
              message: `Correo "${email}" duplicado en el archivo; fila omitida.`,
            });
          } else {
            rowIssues.push({
              row: item.row_number,
              field: 'email',
              code: 'DUPLICATE_EMAIL',
              severity: 'error',
              message: `El correo "${email}" está repetido en el archivo.`,
            });
          }
        }
        seenEmailsInFile.add(email);

        if (existingEmails.has(email) && !item.dto.address_line_1) {
          if (ctx.input.uniqueness_rule === 'skip') {
            action = 'skip';
            rowIssues.push({
              row: item.row_number,
              field: 'email',
              code: 'EMAIL_EXISTS_SKIPPED',
              severity: 'warning',
              message: `El correo "${email}" ya existe en la organización; fila omitida.`,
            });
          } else {
            rowIssues.push({
              row: item.row_number,
              field: 'email',
              code: 'EMAIL_ALREADY_EXISTS',
              severity: 'error',
              message: `El correo "${email}" ya está registrado en la organización.`,
            });
          }
        }
      }

      if (item.dto.document_number) {
        const docKey = `${(item.dto.document_type || 'CC').toUpperCase()}:${String(item.dto.document_number).toLowerCase()}`;
        if (existingDocs.has(docKey) && !item.dto.address_line_1) {
          if (ctx.input.uniqueness_rule === 'skip') {
            action = 'skip';
            rowIssues.push({
              row: item.row_number,
              field: 'document_number',
              code: 'DOCUMENT_EXISTS_SKIPPED',
              severity: 'warning',
              message: `El documento "${item.dto.document_number}" ya existe; fila omitida.`,
            });
          } else {
            rowIssues.push({
              row: item.row_number,
              field: 'document_number',
              code: 'DOCUMENT_ALREADY_EXISTS',
              severity: 'error',
              message: `Ya existe un cliente con el documento "${item.dto.document_number}".`,
            });
          }
        }
      }

      if (rowIssues.some((i) => i.severity === 'error')) {
        action = 'error';
      }

      allIssues.push(...rowIssues);
      preparedRows.push({
        row_number: item.row_number,
        data: item.dto,
        action,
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
    const CHUNK_SIZE = 100;
    const out: BulkImportApplyRowResult[] = [];

    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const chunk = rows.slice(i, i + CHUNK_SIZE);
      const res = await this.customersBulk
        .uploadCustomers({
          customers: chunk.map((r) => r.data as any),
        })
        .catch((err: unknown) => {
          out.push(...failedApplyResults(chunk, err, 'APPLY_BATCH_FAILED'));
          return null;
        });
      if (!res) continue;

      for (let j = 0; j < chunk.length; j++) {
        const prepared = chunk[j];
        const item = res.results[j];
        if (!item) {
          out.push({
            row: prepared.row_number,
            status: 'failed',
            message: 'Sin respuesta del servicio de clientes.',
          });
          continue;
        }
        if (item.status === 'success' || item.status === 'location_added') {
          out.push({
            row: prepared.row_number,
            status: item.status === 'location_added' ? 'updated' : 'created',
            id: item.customer?.id,
            label: `${prepared.data.first_name ?? ''} ${prepared.data.last_name ?? ''}`.trim(),
            message: item.message,
          });
        } else if (item.status === 'warning') {
          out.push({
            row: prepared.row_number,
            status: 'skipped',
            label: `${prepared.data.first_name ?? ''} ${prepared.data.last_name ?? ''}`.trim(),
            message: item.message,
          });
        } else {
          out.push({
            row: prepared.row_number,
            status: 'failed',
            code: item.row_error?.code,
            label: `${prepared.data.first_name ?? ''} ${prepared.data.last_name ?? ''}`.trim(),
            message: item.row_error?.message ?? item.message,
          });
        }
      }
    }

    return out;
  }

  private splitName(
    first?: string,
    last?: string,
    full?: string,
    legal?: string,
  ): { firstName: string; lastName: string } {
    if (first?.trim()) {
      return {
        firstName: first.trim(),
        lastName: last?.trim() || '-',
      };
    }
    // «Nombre cliente» next to «Apellidos cliente»: the last names come apart.
    if (full?.trim() && last?.trim()) {
      const surnames = last.trim();
      const whole = full.trim();
      const names = whole.toLowerCase().endsWith(` ${surnames.toLowerCase()}`) ? whole.slice(0, -surnames.length).trim() : whole;
      return { firstName: names, lastName: surnames };
    }
    // A last name alone is the only name the file brings: it is never dropped.
    const source = (full?.trim() || legal?.trim() || last || '').trim();
    if (!source) return { firstName: '', lastName: '' };
    const { first_name, last_name } = splitNamesFirst(source);
    return { firstName: first_name, lastName: last_name ?? '-' };
  }
}
