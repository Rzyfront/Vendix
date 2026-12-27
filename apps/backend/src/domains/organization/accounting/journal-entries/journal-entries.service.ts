import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

import {
  JournalEntriesService as StoreJournalEntriesService,
  entryFilterConditions,
} from '../../../store/accounting/journal-entries/journal-entries.service';
import { JournalEntryFlowService } from '../../../store/accounting/journal-entries/journal-entry-flow.service';
import { storedEntryType } from '../../../store/accounting/source-documents/source-document-registry';
import { CreateJournalEntryDto } from '../../../store/accounting/journal-entries/dto/create-journal-entry.dto';
import { UpdateJournalEntryDto } from '../../../store/accounting/journal-entries/dto/update-journal-entry.dto';
import { OrgQueryJournalEntryDto } from './dto/org-query-journal-entry.dto';
import {
  QueryEntriesBySourceDto,
  QuerySourceDocumentsDto,
  QueryThirdPartiesDto,
} from '../../../store/accounting/journal-entries/dto/query-journal-entry.dto';
import { searchThirdParties } from '../../../store/accounting/third-parties/third-party-search';
import {
  DocumentRef,
  RawQueryClient,
  SourceDocumentResolverService,
} from '../../../store/accounting/source-documents/source-document-resolver.service';
import { SourceDocumentType } from '../../../store/accounting/source-documents/source-document-registry';

import { OrgAccountingScopeService } from '../org-accounting-scope.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import {
  NO_ESTABLISHMENT_LABEL,
  establishmentLineWhere,
} from '../../reports/financial/org-financial-reports.service';

const ENTRY_INCLUDE = {
  accounting_entry_lines: {
    include: {
      account: {
        select: {
          id: true,
          code: true,
          name: true,
          account_type: true,
          nature: true,
        },
      },
    },
    orderBy: { id: 'asc' as const },
  },
  fiscal_period: {
    select: {
      id: true,
      name: true,
      start_date: true,
      end_date: true,
      status: true,
    },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  posted_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  store: {
    select: { id: true, name: true },
  },
};

/**
 * Org-native journal entries (libro diario de la organización).
 *
 * Reads (F9-R2): `store_id` = a store of the org, `'none'` = «Sin
 * establecimiento (organización)», absent = «Todos (consolidado)». An entry is
 * listed in a store when any of its lines belongs to it
 * (`COALESCE(line.store_id, entry.store_id)`, M5a); the response says which
 * establishment it read, by name.
 *
 * Writes (F9-R4): the organization picks the establishment of a manual entry.
 * A store → the entry is that store's (delegated under that store's context).
 * `null` → «Sin establecimiento (organización)»: under fiscal_scope
 * ORGANIZATION the entry is written without a store and its entity is
 * resolved by `FiscalScopeService`, with no pivot store. Under STORE every
 * entry belongs to a store (its NIT).
 */
@Injectable()
export class OrgJournalEntriesService {
  /** FT1 · RT1.1: catálogo y resolvedor del documento origen (sin dependencias). */
  private readonly source_documents = new SourceDocumentResolverService();

  constructor(
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly orgScope: OrgAccountingScopeService,
    private readonly storeJournalEntries: StoreJournalEntriesService,
    private readonly journalFlow: JournalEntryFlowService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  async findAll(query: OrgQueryJournalEntryDto) {
    const orgId = this.orgScope.requireOrgId();

    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      fiscal_period_id,
      entry_type,
      status,
      store_id,
    } = query;

    const skip = (page - 1) * limit;

    let store_name: string | null = null;
    if (typeof store_id === 'number') {
      // Per-store breakdown: validate store ownership.
      const store = await this.orgScope.assertStoreInOrg(store_id);
      store_name = store.name;
    }

    // FT2 · RT2.1: mismos filtros que la tienda; el número de documento se
    // busca en toda la organización (o en la tienda elegida). La tienda de la
    // línea se cruza con cuenta y tercero en la misma línea.
    const filter_conditions = await entryFilterConditions(
      this.source_documents,
      this.raw(),
      { organization_id: orgId, store_id: typeof store_id === 'number' ? store_id : null },
      query,
      store_id != null ? establishmentLineWhere(store_id) : undefined,
    );
    const where: Prisma.accounting_entriesWhereInput = {
      ...(filter_conditions.length > 0 && { AND: filter_conditions }),
      ...(search && {
        OR: [
          { entry_number: { contains: search, mode: 'insensitive' as const } },
          { description: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(fiscal_period_id && { fiscal_period_id }),
      ...(entry_type && { entry_type: storedEntryType(entry_type) as any }),
      ...(status && { status: status as any }),
    };

    // OrganizationPrismaService auto-scopes by organization_id.
    const [data, total] = await Promise.all([
      this.orgPrisma.accounting_entries.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: ENTRY_INCLUDE,
      }),
      this.orgPrisma.accounting_entries.count({ where }),
    ]);

    return {
      data: await this.source_documents.decorateEntries(this.raw(), orgId, data as any[]),
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
        establishment:
          store_id == null ? 'all' : store_id === 'none' ? 'none' : 'store',
        store_name,
        scope_label:
          store_id == null
            ? 'Todos (consolidado)'
            : store_id === 'none'
              ? NO_ESTABLISHMENT_LABEL
              : store_name,
      },
    };
  }

  async findOne(id: number) {
    // Auto-scoped by organization_id.
    const entry = await this.orgPrisma.accounting_entries.findFirst({
      where: { id },
      include: ENTRY_INCLUDE,
    });
    if (!entry) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_002);
    }
    const [decorated] = await this.source_documents.decorateEntries(
      this.raw(),
      this.orgScope.requireOrgId(),
      [entry as any],
    );
    return decorated;
  }

  /** FT2 · RT2.1: tipos de documento origen (mismo catálogo que la tienda). */
  sourceDocumentTypes() {
    return this.storeJournalEntries.sourceDocumentTypes();
  }

  /**
   * FT2 · RT2.2: terceros de la organización por NIT o nombre; con `store_id`
   * (validada contra la organización), solo los de esa tienda.
   */
  async searchThirdParties(query: QueryThirdPartiesDto) {
    const orgId = this.orgScope.requireOrgId();
    const store_id = query.store_id ?? null;
    if (store_id != null) await this.orgScope.assertStoreInOrg(store_id);
    // OrganizationPrismaService scopes the lines by entry.organization_id.
    const lines_where: Prisma.accounting_entry_linesWhereInput =
      store_id != null ? establishmentLineWhere(store_id) : {};
    return searchThirdParties(
      this.raw(),
      this.orgPrisma,
      lines_where,
      { organization_id: orgId, store_id },
      query.search,
      query.limit,
    );
  }

  /** FT1 · RT1.3: asientos de un documento de la organización; ajeno → 404. */
  async findBySource(query: QueryEntriesBySourceDto & { store_id?: number }) {
    const orgId = this.orgScope.requireOrgId();
    if (query.store_id != null) await this.orgScope.assertStoreInOrg(query.store_id);
    const ref: DocumentRef = {
      type: query.document_type as SourceDocumentType,
      id: Number(query.document_id),
    };
    const document = await this.source_documents.findDocument(this.raw(), ref, {
      organization_id: orgId,
      store_id: query.store_id ?? null,
    });
    if (!document) {
      throw new VendixHttpException(ErrorCodes.ACC_SOURCE_DOC_002);
    }
    const refs = await this.source_documents.relatedDocuments(this.raw(), orgId, ref);
    const where = await this.source_documents.entriesWhereForDocuments(this.raw(), orgId, refs);
    const entries = await this.orgPrisma.accounting_entries.findMany({
      where,
      include: ENTRY_INCLUDE,
      orderBy: [{ entry_date: 'asc' }, { id: 'asc' }],
    });
    const ids = entries.map((e: any) => e.id);
    const reversals = ids.length
      ? await this.orgPrisma.accounting_entries.findMany({
          where: {
            id: { notIn: ids },
            OR: [
              { reversal_of_entry_id: { in: ids } },
              { source_type: 'reversal', source_id: { in: ids } },
            ],
          },
          include: ENTRY_INCLUDE,
          orderBy: [{ entry_date: 'asc' }, { id: 'asc' }],
        })
      : [];
    const all = [...entries, ...reversals];
    return {
      document: {
        label: document.label,
        reference: document.reference,
        display: document.reference ? `${document.label} ${document.reference}` : document.label,
      },
      entries: await this.source_documents.decorateEntries(this.raw(), orgId, all as any[]),
      totals: {
        count: all.length,
        total_debit: all.reduce((sum: number, e: any) => sum + Number(e.total_debit), 0),
        total_credit: all.reduce((sum: number, e: any) => sum + Number(e.total_credit), 0),
      },
    };
  }

  /** FT1 · RT1.5: documentos de la organización para el origen del asiento manual. */
  async searchSourceDocuments(query: QuerySourceDocumentsDto & { store_id?: number }) {
    const orgId = this.orgScope.requireOrgId();
    if (query.store_id != null) await this.orgScope.assertStoreInOrg(query.store_id);
    const rows = await this.source_documents.searchDocuments(
      this.raw(),
      query.document_type as SourceDocumentType,
      { organization_id: orgId, store_id: query.store_id ?? null },
      query,
    );
    return rows.map((d) => ({
      document_type: d.type,
      document_id: d.id,
      label: d.label,
      reference: d.reference,
      display: d.reference ? `${d.label} ${d.reference}` : d.label,
      third_party_name: d.third_party_name,
      third_party_tax_id: d.third_party_tax_id,
      document_date: d.document_date,
    }));
  }

  /** FT1 · RT1.4: conteo de asientos «Sin documento origen» de la organización. */
  async sourceSummary(store_id?: number) {
    if (store_id != null) await this.orgScope.assertStoreInOrg(store_id);
    const scope: Prisma.accounting_entriesWhereInput = store_id ? { store_id } : {};
    const [total, without_source, manual] = await Promise.all([
      this.orgPrisma.accounting_entries.count({ where: scope }),
      this.orgPrisma.accounting_entries.count({
        where: { AND: [scope, this.source_documents.withoutSourceWhere()] },
      }),
      this.orgPrisma.accounting_entries.count({
        where: { AND: [scope, this.source_documents.manualWhere()] },
      }),
    ]);
    return { total, without_source, manual };
  }

  private raw(): RawQueryClient {
    return this.orgPrisma as unknown as RawQueryClient;
  }

  async create(dto: CreateJournalEntryDto, store_id_filter?: number) {
    const organization_id = this.orgScope.requireOrgId();
    const fiscal_scope =
      await this.fiscalScope.requireFiscalScope(organization_id);
    const target: number | null | undefined =
      store_id_filter ?? dto.store_id;

    if (target === undefined) {
      if (fiscal_scope === 'STORE') {
        // One store: nothing to pick. Several: the request must say which.
        const scope = await this.orgScope.resolveEffectiveFiscalScope({});
        return this.createForStore(dto, scope.store_id!);
      }
      throw new BadRequestException(
        'Elige el establecimiento del asiento: una tienda o «Sin establecimiento (organización)».',
      );
    }

    if (target === null) {
      if (fiscal_scope === 'STORE') {
        throw new BadRequestException(
          'Con contabilidad por tienda cada asiento es de una tienda: elige el establecimiento.',
        );
      }
      // «Sin establecimiento (organización)»: no store context, no pivot; the
      // store service resolves the entity of the organization.
      return this.storeJournalEntries.create({ ...dto, store_id: null });
    }

    return this.createForStore(dto, target);
  }

  private createForStore(dto: CreateJournalEntryDto, store_id: number) {
    return this.orgScope.runWithStoreContext(store_id, () =>
      this.storeJournalEntries.create({ ...dto, store_id }),
    );
  }

  async update(
    id: number,
    dto: UpdateJournalEntryDto,
    store_id_filter?: number,
  ) {
    return this.runForEntry(id, store_id_filter, () =>
      this.storeJournalEntries.update(id, dto),
    );
  }

  async remove(id: number, store_id_filter?: number) {
    return this.runForEntry(id, store_id_filter, () =>
      this.storeJournalEntries.remove(id),
    );
  }

  async post(id: number, store_id_filter?: number) {
    return this.runForEntry(id, store_id_filter, () =>
      this.journalFlow.post(id),
    );
  }

  async voidEntry(id: number, store_id_filter?: number) {
    return this.runForEntry(id, store_id_filter, () =>
      this.journalFlow.void(id),
    );
  }

  /**
   * Runs a mutation of an existing entry in its own establishment: under the
   * context of its store, or — for an entry of the organization (no store,
   * fiscal_scope ORGANIZATION) — in the organization context, never under a
   * pivot store (F9-R4).
   */
  private async runForEntry<T>(
    id: number,
    store_id_filter: number | undefined,
    callback: () => Promise<T>,
  ): Promise<T> {
    if (store_id_filter != null) {
      return this.orgScope.runWithStoreContext(store_id_filter, callback);
    }
    const entry = await this.orgPrisma.accounting_entries.findFirst({
      where: { id },
      select: { id: true, store_id: true },
    });
    if (!entry) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_002);
    }
    if (entry.store_id) {
      return this.orgScope.runWithStoreContext(entry.store_id, callback);
    }
    const fiscal_scope = await this.fiscalScope.requireFiscalScope(
      this.orgScope.requireOrgId(),
    );
    if (fiscal_scope === 'STORE') {
      throw new BadRequestException(
        'Este asiento no tiene tienda: con contabilidad por tienda indica el establecimiento.',
      );
    }
    return callback();
  }
}
