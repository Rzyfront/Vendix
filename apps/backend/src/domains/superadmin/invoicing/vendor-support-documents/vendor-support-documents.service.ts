import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import { S3Service } from '../../../../common/services/s3.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { CreateVendorSupportDocumentDto } from './dto/create-vendor-support-document.dto';
import { UpdateVendorSupportDocumentDto } from './dto/update-vendor-support-document.dto';
import { QueryVendorSupportDocumentDto } from './dto/query-vendor-support-document.dto';
import {
  VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE,
  entityAccountProblem,
  normalizeAccountCode,
} from '../../../store/accounting/shared/entity-account-code';
import {
  WithholdingLine,
  WithholdingTypeValue,
  buildWithholdingAccountRole,
} from '../../../../common/interfaces/withholding-breakdown.interface';
import { applyOfficialWithholding } from '../../../../common/services/official-fiscal-resolver';
import { findClosedPeriodCovering } from '../../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { findClosedDeclarationsOfSupportDocument } from '../../../fiscal-operations/services/platform-support-documents.util';
import {
  SUPPORT_DOCUMENT_ENTRIES,
  SupportDocumentStep,
  assignSupportDocumentVendor,
  findSupportDocumentEntries,
  sameSupportDocumentVendor,
  supportDocumentEntryFilters,
} from '../../../store/accounting/auto-entries/support-document-entry';
import {
  buildVendorSupportColumns,
  hasCompleteVendorData,
  invalidDocument,
} from './vendor-support-document.rules';
import {
  applyAcceptedAdjustments,
  isAcceptedAdjustment,
  loadAdjustments,
} from './vendor-support-adjustment.records';
import {
  vendorSupportActions,
  vendorSupportTransmissionOutcome,
} from './vendor-support-transmission-state';

/** Un documento de la plataforma recién aprobado: solo lo oye su envío a la DIAN. */
export const VENDOR_SUPPORT_DOCUMENT_APPROVED_EVENT =
  'vendor_support_document.approved';

/** Por qué el envío automático no arrancó; `null` si no hubo problema. */
export interface VendorSupportAutoSendResult {
  send_error: string | null;
}

/** Campos que un PATCH puede dejar vacíos con `null`. */
const CLEARABLE_FIELDS = new Set([
  'vendor_nit_dv',
  'vendor_department_name',
  'vendor_city_code',
  'vendor_city_name',
  'vendor_postal_code',
  'vendor_email',
  'due_date',
  'description',
]);

const EXPENSE_KIND = 'vendor_support_document' as const;

/** Pasado este tiempo, un asiento que falta ya no se está contabilizando. */
const POSTING_STALE_MS = 2 * 60 * 1000;

const INCLUDE_FULL = {
  organization: { select: { id: true, name: true, legal_name: true } },
  approved_journal_entry: {
    select: { id: true, entry_number: true, status: true, entry_date: true },
  },
  paid_journal_entry: {
    select: { id: true, entry_number: true, status: true, entry_date: true },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true, email: true },
  },
};

const TRANSMISSION_SELECT = {
  id: true,
  source_id: true,
  document_number: true,
  transmission_status: true,
  dian_status: true,
  cuds: true,
  error_code: true,
  error_message: true,
  provider_response: true,
  retry_count: true,
  sent_at: true,
  accepted_at: true,
  rejected_at: true,
} satisfies Prisma.fiscal_transmissionsSelect;

type VendorSupportDocument = Prisma.vendor_support_documentsGetPayload<{
  include: typeof INCLUDE_FULL;
}>;

type EntryOwner = Pick<
  VendorSupportDocument,
  'id' | 'organization_id' | 'total'
>;

const VENDOR_DOC_ACCEPTED_CONTENT_TYPES = new Set(['application/pdf']);

@Injectable()
export class VendorSupportDocumentsService {
  private readonly logger = new Logger(VendorSupportDocumentsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly platformOrgService: PlatformOrgService,
    private readonly s3Service: S3Service,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private async requirePlatformContext() {
    const ctx = await this.platformOrgService.getPlatformContext();
    if (!ctx) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'Vendix platform organization is not bootstrapped',
      );
    }
    return ctx;
  }

  /**
   * r9 H3 — the account is the one the approval entry posts the expense to,
   * so it must be an active auxiliary expense/cost account of the platform
   * chart (same rule as an expense category), not just an existing code.
   */
  private async requireAccountCodeExists(
    organization_id: number,
    accounting_entity_id: number,
    account_code: string,
  ): Promise<void> {
    const code = normalizeAccountCode(account_code) ?? account_code;
    const select = { code: true, name: true, is_active: true, accepts_entries: true };
    const charts = this.prisma.withoutScope().chart_of_accounts;
    const account =
      (await charts.findFirst({
        where: { organization_id, accounting_entity_id, code },
        select,
      })) ??
      (await charts.findFirst({
        where: { organization_id, accounting_entity_id: null, code },
        select,
      }));
    const problem = entityAccountProblem(
      code,
      account,
      VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE,
    );
    if (problem) {
      throw new VendixHttpException(
        ErrorCodes.ACC_ENTITY_ACCOUNT_001,
        `${VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE.entity_label} no se guardó: ${problem}.`,
        { account_code: code },
      );
    }
  }

  private async findDocOrThrow(id: number, organization_id: number) {
    const doc = await this.prisma
      .withoutScope()
      .vendor_support_documents.findFirst({
        where: { id, organization_id },
        include: INCLUDE_FULL,
      });
    if (!doc) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'No se encontró el documento soporte.',
      );
    }
    return doc;
  }

  async findAll(query: QueryVendorSupportDocumentDto) {
    const ctx = await this.requirePlatformContext();
    const {
      status,
      vendor_nit,
      date_from,
      date_to,
      search,
      page = 1,
      limit = 10,
      sort_by = 'issue_date',
      sort_order = 'desc',
    } = query;

    const skip = (page - 1) * limit;

    const where: Prisma.vendor_support_documentsWhereInput = {
      organization_id: ctx.organization_id,
      ...(status && { status: status as any }),
      ...(vendor_nit && {
        vendor_nit: { contains: vendor_nit, mode: 'insensitive' as const },
      }),
      ...((date_from || date_to) && {
        issue_date: {
          ...(date_from && { gte: new Date(date_from) }),
          ...(date_to && { lte: new Date(date_to) }),
        },
      }),
      ...(search && {
        OR: [
          { vendor_name: { contains: search, mode: 'insensitive' as const } },
          { invoice_number: { contains: search, mode: 'insensitive' as const } },
          { description: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
    };

    const [data, total] = await Promise.all([
      this.prisma.withoutScope().vendor_support_documents.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: INCLUDE_FULL,
      }),
      this.prisma.withoutScope().vendor_support_documents.count({ where }),
    ]);

    return {
      data: await this.withFiscalState(data),
      total,
      page,
      limit,
    };
  }

  async findOne(id: number) {
    const ctx = await this.requirePlatformContext();
    const doc = await this.present(id, ctx.organization_id);
    return {
      ...doc,
      /** Para avisar antes de anular: esas declaraciones no se recalculan. */
      closed_declarations:
        doc.status === 'approved' || doc.status === 'paid'
          ? await findClosedDeclarationsOfSupportDocument(
              this.prisma.withoutScope(),
              doc,
              doc.approved_journal_entry_id ??
                (await this.findEntry(doc, 'approved'))?.id ??
                null,
            )
          : [],
    };
  }

  /** Lee el documento de nuevo, con su estado ante la DIAN. */
  private async present(id: number, organization_id: number) {
    const [doc] = await this.withFiscalState([
      await this.findDocOrThrow(id, organization_id),
    ]);
    return doc;
  }

  private async withFiscalState(docs: VendorSupportDocument[]) {
    const transmissions = docs.length
      ? await this.prisma.withoutScope().fiscal_transmissions.findMany({
          where: {
            organization_id: docs[0].organization_id,
            source_type: 'vendor_support_document',
            source_id: { in: docs.map((doc) => doc.id) },
          },
          select: TRANSMISSION_SELECT,
          orderBy: { created_at: 'asc' },
        })
      : [];
    const by_doc = new Map(transmissions.map((t) => [t.source_id, t]));
    const stale = (doc: VendorSupportDocument) =>
      Date.now() - (doc.updated_at?.getTime() ?? 0) >= POSTING_STALE_MS;
    const unposted = new Set(
      (await this.missingReversals(docs.filter(stale))).keys(),
    );
    for (const doc of docs) {
      if (
        !this.stepsWithoutLink(doc).length ||
        !stale(doc)
      ) {
        continue;
      }
      if ((await this.missingSteps(doc)).length) unposted.add(doc.id);
    }
    return docs.map((doc) => {
      const transmission = by_doc.get(doc.id) ?? null;
      const outcome = vendorSupportTransmissionOutcome(transmission);
      // La respuesta cruda de la DIAN no hace falta en la pantalla.
      const { provider_response: _raw, ...fiscal_transmission } =
        transmission ?? { provider_response: null };
      return {
        ...doc,
        has_pdf: Boolean(doc.pdf_s3_key),
        fiscal_transmission: transmission ? fiscal_transmission : null,
        fiscal_outcome: outcome,
        actions: {
          ...vendorSupportActions(doc.status, outcome),
          /** Falta su asiento, o su reverso si está anulado: se puede repetir. */
          can_post_entry: unposted.has(doc.id),
        },
      };
    });
  }

  /** Asientos que el documento debería tener y no están enlazados. */
  private stepsWithoutLink(
    doc: Pick<
      VendorSupportDocument,
      'status' | 'approved_journal_entry_id' | 'paid_journal_entry_id'
    >,
  ): SupportDocumentStep[] {
    const steps: SupportDocumentStep[] = [];
    if (doc.status !== 'approved' && doc.status !== 'paid') return steps;
    if (!doc.approved_journal_entry_id) steps.push('approved');
    if (doc.status === 'paid' && !doc.paid_journal_entry_id) steps.push('paid');
    return steps;
  }

  /** Los que tampoco están en el libro (la bandeja pudo contabilizarlos). */
  private async missingSteps(
    doc: VendorSupportDocument,
  ): Promise<SupportDocumentStep[]> {
    const missing: SupportDocumentStep[] = [];
    for (const step of this.stepsWithoutLink(doc)) {
      if (!(await this.findEntry(doc, step))) missing.push(step);
    }
    return missing;
  }

  /**
   * Anulados cuyo asiento sigue vivo: el servidor se reinició entre anular y
   * reversar. Solo mira los asientos con tipo propio; lo contabilizado antes de
   * QUI-1377 pudo ajustarse a mano.
   */
  private async missingReversals(
    docs: Pick<VendorSupportDocument, 'id' | 'organization_id' | 'status'>[],
  ): Promise<Map<number, SupportDocumentStep[]>> {
    const missing = new Map<number, SupportDocumentStep[]>();
    let voided = docs.filter((doc) => doc.status === 'void');
    if (!voided.length) return missing;
    // Los que anuló una nota de ajuste los reversa la nota, no el asiento entero.
    const by_note = new Set(
      (
        await loadAdjustments(
          this.prisma.withoutScope(),
          voided[0].organization_id,
          voided.map((doc) => doc.id),
        )
      )
        .filter(isAcceptedAdjustment)
        .map((note) => note.document_id),
    );
    voided = voided.filter((doc) => !by_note.has(doc.id));
    if (!voided.length) return missing;
    const kinds = Object.entries(SUPPORT_DOCUMENT_ENTRIES) as [
      SupportDocumentStep,
      (typeof SUPPORT_DOCUMENT_ENTRIES)[SupportDocumentStep],
    ][];
    const entries = await this.prisma
      .withoutScope()
      .accounting_entries.findMany({
        where: {
          organization_id: voided[0].organization_id,
          source_id: { in: voided.map((doc) => doc.id) },
          source_type: {
            in: kinds.flatMap(([, k]) => [k.source_type, k.reversal.source_type]),
          },
        },
        select: { source_id: true, source_type: true, status: true },
      });
    for (const { id } of voided) {
      const own = entries.filter((entry) => entry.source_id === id);
      const steps = kinds
        .filter(
          ([, kind]) =>
            own.some(
              (e) => e.source_type === kind.source_type && e.status !== 'voided',
            ) && !own.some((e) => e.source_type === kind.reversal.source_type),
        )
        .map(([step]) => step);
      if (steps.length) missing.set(id, steps);
    }
    return missing;
  }

  /**
   * Bloquea el documento mientras se decide. El envío a la DIAN toma el mismo
   * candado, así que corregir o anular nunca se cruza con un envío en curso.
   */
  private async withLockedDocument<T>(
    id: number,
    organization_id: number,
    work: (
      tx: Prisma.TransactionClient,
      doc: Prisma.vendor_support_documentsGetPayload<object>,
      outcome: ReturnType<typeof vendorSupportTransmissionOutcome>,
      transmission_id: number | null,
    ) => Promise<T>,
  ): Promise<T> {
    return this.prisma.withoutScope().$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM vendor_support_documents WHERE id = ${id} FOR UPDATE`;
      const doc = await tx.vendor_support_documents.findFirst({
        where: { id, organization_id },
      });
      if (!doc) {
        throw new VendixHttpException(
          ErrorCodes.SYS_NOT_FOUND_001,
          'No se encontró el documento soporte.',
        );
      }
      const transmission = await tx.fiscal_transmissions.findFirst({
        where: {
          organization_id,
          source_type: 'vendor_support_document',
          source_id: id,
        },
        orderBy: { created_at: 'desc' },
      });
      return work(
        tx,
        doc,
        vendorSupportTransmissionOutcome(transmission),
        transmission?.id ?? null,
      );
    });
  }

  /** Retenciones practicadas al proveedor, con la tarifa vigente en la compra. */
  private async resolveWithholdings(
    organization_id: number,
    concept_ids: number[],
    issue_date: Date,
    amounts: { subtotal: Prisma.Decimal; tax_amount: Prisma.Decimal; total: Prisma.Decimal },
  ): Promise<{
    withholdings: Prisma.InputJsonValue;
    withholding_amount: Prisma.Decimal;
  }> {
    const ids = [...new Set(concept_ids)];
    const client = this.prisma.withoutScope();
    const concepts = ids.length
      ? await client.withholding_concepts.findMany({
          where: {
            id: { in: ids },
            organization_id,
            accounting_entity_id: null,
            is_active: true,
          },
        })
      : [];
    if (concepts.length !== ids.length) {
      invalidDocument('Una de las retenciones elegidas ya no está disponible.');
    }
    const effective = await applyOfficialWithholding(
      client,
      concepts,
      issue_date.toISOString().slice(0, 10),
    );
    const lines = effective.map(({ concept, rate }): WithholdingLine => {
      const type = concept.withholding_type as WithholdingTypeValue;
      const base = type === 'reteiva' ? amounts.tax_amount : amounts.subtotal;
      return {
        withholding_type: type,
        concept_code: concept.code,
        concept_id: concept.id,
        rate,
        base: base.toNumber(),
        amount: base.times(rate).toDecimalPlaces(2).toNumber(),
        role: 'practiced',
        account_role: buildWithholdingAccountRole('practiced', type),
        account_code: concept.account_code,
      };
    });
    if (lines.some((line) => line.amount <= 0)) {
      invalidDocument(
        'Una de las retenciones queda en cero: quítala o revisa el IVA de la compra.',
      );
    }
    const withholding_amount = lines.reduce(
      (sum, line) => sum.plus(line.amount),
      new Prisma.Decimal(0),
    );
    if (withholding_amount.greaterThanOrEqualTo(amounts.total)) {
      invalidDocument('Las retenciones no pueden superar el total de la compra.');
    }
    return {
      withholdings: lines.map((line) => ({
        ...line,
        name: concepts.find((c) => c.id === line.concept_id)?.name ?? null,
      })) as unknown as Prisma.InputJsonValue,
      withholding_amount,
    };
  }

  private rethrowDuplicate(error: unknown): never {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'Ya existe un documento soporte de este proveedor con esa referencia.',
      );
    }
    throw error;
  }

  async create(dto: CreateVendorSupportDocumentDto, userId: number | null) {
    const ctx = await this.requirePlatformContext();

    await this.requireAccountCodeExists(
      ctx.organization_id,
      ctx.accounting_entity_id,
      dto.account_code,
    );

    const columns = buildVendorSupportColumns(dto);
    const withholding = await this.resolveWithholdings(
      ctx.organization_id,
      dto.withholding_concept_ids ?? [],
      columns.issue_date,
      columns,
    );

    const created = await this.prisma
      .withoutScope()
      .vendor_support_documents.create({
        data: {
          ...columns,
          ...withholding,
          organization_id: ctx.organization_id,
          status: 'pending',
          created_by_user_id: userId ?? null,
        },
        select: { id: true },
      })
      .catch((error) => this.rethrowDuplicate(error));

    return this.present(created.id, ctx.organization_id);
  }

  /** Lo guardado, con la forma del formulario, para completar un PATCH parcial. */
  private asDto(
    doc: Prisma.vendor_support_documentsGetPayload<object>,
  ): CreateVendorSupportDocumentDto {
    const day = (value: Date | null) => value?.toISOString().slice(0, 10);
    const withholdings = (doc.withholdings ?? []) as unknown as WithholdingLine[];
    return {
      vendor_document_type: doc.vendor_document_type ?? '',
      vendor_nit: doc.vendor_nit,
      vendor_name: doc.vendor_name,
      vendor_person_type: doc.vendor_person_type ?? '',
      vendor_country_code: doc.vendor_country_code ?? '',
      vendor_department_name: doc.vendor_department_name ?? undefined,
      vendor_city_code: doc.vendor_city_code ?? undefined,
      vendor_city_name: doc.vendor_city_name ?? undefined,
      vendor_address: doc.vendor_address ?? '',
      vendor_postal_code: doc.vendor_postal_code ?? undefined,
      vendor_email: doc.vendor_email ?? undefined,
      invoice_number: doc.invoice_number,
      issue_date: day(doc.issue_date)!,
      items: (doc.items ??
        []) as unknown as CreateVendorSupportDocumentDto['items'],
      tax_rate: Number(doc.tax_rate ?? 0),
      withholding_concept_ids: withholdings.map((line) => line.concept_id!),
      payment_form: doc.payment_form ?? '',
      payment_means_code: doc.payment_means_code ?? '',
      due_date: day(doc.due_date),
      account_code: doc.account_code,
      description: doc.description ?? undefined,
    };
  }

  /**
   * Pendiente: se edita todo. Aprobado y sin aceptar por la DIAN: se corrigen
   * los datos del proveedor y los textos; los valores ya están contabilizados.
   * Si cambia el proveedor, sus asientos pasan al nuevo en la misma transacción.
   */
  async update(
    id: number,
    dto: UpdateVendorSupportDocumentDto,
    _userId: number | null,
  ) {
    const ctx = await this.requirePlatformContext();
    await this.withLockedDocument(
      id,
      ctx.organization_id,
      async (tx, doc, outcome) => {
        const actions = vendorSupportActions(doc.status, outcome);
        if (!actions.can_edit && !actions.can_correct) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'Este documento soporte ya no se puede modificar.',
          );
        }
        const provided = Object.fromEntries(
          Object.entries(dto).filter(
            ([key, value]) =>
              value !== undefined &&
              (value !== null || CLEARABLE_FIELDS.has(key)),
          ),
        );
        const merged: CreateVendorSupportDocumentDto = {
          ...this.asDto(doc),
          ...provided,
        };
        const columns = buildVendorSupportColumns(merged);

        if (actions.can_edit) {
          await this.requireAccountCodeExists(
            ctx.organization_id,
            ctx.accounting_entity_id,
            merged.account_code,
          );
          const withholding = await this.resolveWithholdings(
            ctx.organization_id,
            merged.withholding_concept_ids ?? [],
            columns.issue_date,
            columns,
          );
          await tx.vendor_support_documents.update({
            where: { id: doc.id },
            data: { ...columns, ...withholding, updated_at: new Date() },
          });
          return;
        }

        const stored_ids = this.asDto(doc).withholding_concept_ids ?? [];
        const new_ids = merged.withholding_concept_ids ?? [];
        const same_values =
          columns.subtotal.equals(doc.subtotal ?? doc.total) &&
          columns.tax_amount.equals(doc.tax_amount ?? 0) &&
          columns.total.equals(doc.total) &&
          columns.account_code === doc.account_code &&
          [...stored_ids].sort().join() === [...new_ids].sort().join();
        if (!same_values) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'Los valores, las retenciones y la cuenta ya están en la contabilidad. Para cambiarlos, anula este documento y crea otro.',
          );
        }
        // Las declaraciones toman la retención y el IVA del mes de la compra.
        const month = (date: Date) => date.toISOString().slice(0, 7);
        if (month(columns.issue_date) !== month(doc.issue_date)) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            'La fecha solo se puede corregir dentro del mismo mes, porque de ella dependen las declaraciones. Para pasarla a otro mes, anula este documento y crea otro.',
          );
        }
        if (!sameSupportDocumentVendor(doc, columns)) {
          await this.moveEntriesToVendor(tx, doc, columns);
        }
        await tx.vendor_support_documents.update({
          where: { id: doc.id },
          data: { ...columns, updated_at: new Date() },
        });
      },
    ).catch((error) => this.rethrowDuplicate(error));

    return this.present(id, ctx.organization_id);
  }

  /**
   * El saldo por pagar y las retenciones van por tercero: al corregir el
   * proveedor, lo ya contabilizado pasa al nuevo. Un período cerrado no se toca:
   * ahí no se cambia de proveedor, solo se completa su tipo de documento o DV.
   */
  private async moveEntriesToVendor(
    tx: Prisma.TransactionClient,
    doc: Prisma.vendor_support_documentsGetPayload<object>,
    vendor: Parameters<typeof assignSupportDocumentVendor>[2],
  ): Promise<void> {
    const entries = await findSupportDocumentEntries(
      tx,
      doc.organization_id,
      doc,
    );
    const same_party =
      doc.vendor_nit === vendor.vendor_nit &&
      doc.vendor_name === vendor.vendor_name;
    const open_ids: number[] = [];
    for (const entry of entries) {
      const closed =
        entry.accounting_entity_id &&
        (await findClosedPeriodCovering(tx, {
          organization_id: doc.organization_id,
          accounting_entity_id: entry.accounting_entity_id,
          date: entry.entry_date,
        }));
      if (!closed) {
        open_ids.push(entry.id);
      } else if (!same_party) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'El proveedor ya no se puede cambiar: el período contable de esta compra está cerrado. Anula este documento y crea otro con el proveedor correcto.',
        );
      }
    }
    await assignSupportDocumentVendor(tx, open_ids, vendor);
  }

  async approve(id: number, userId: number | null) {
    const ctx = await this.requirePlatformContext();
    const doc = await this.findDocOrThrow(id, ctx.organization_id);

    if (doc.status === 'void') {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'Un documento soporte anulado no se puede aprobar.',
      );
    }
    if (doc.status === 'pending' && !hasCompleteVendorData(doc)) {
      invalidDocument(
        'Completa los datos del proveedor y de la compra antes de aprobar.',
      );
    }

    // Solo una petición aprueba: un segundo clic lee el resultado y no repite
    // el asiento ni el envío.
    const claimed = await this.prisma
      .withoutScope()
      .vendor_support_documents.updateMany({
        where: { id, organization_id: ctx.organization_id, status: 'pending' },
        data: { status: 'approved', updated_at: new Date() },
      });
    if (claimed.count !== 1) {
      await this.postMissingEntries(id, ctx.organization_id, userId);
      return this.present(id, ctx.organization_id);
    }

    // Se relee: pudo editarse entre la lectura y la aprobación.
    const approved = await this.findDocOrThrow(id, ctx.organization_id);
    await this.postStep(approved, 'approved', userId);

    // Evento propio: un gasto aprobado en una tienda usa `expense.approved` y
    // no puede llegar al envío de la plataforma.
    let send_error: string | null = null;
    try {
      const results: Array<VendorSupportAutoSendResult | undefined> =
        await this.eventEmitter.emitAsync(
          VENDOR_SUPPORT_DOCUMENT_APPROVED_EVENT,
          { document_id: id },
        );
      send_error = results.find((r) => r?.send_error)?.send_error ?? null;
    } catch (error) {
      this.logger.error(
        `Auto-transmit failed for vendor support document #${id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { ...(await this.present(id, ctx.organization_id)), send_error };
  }

  /**
   * El estado se guarda antes que el asiento: si el servidor se reinicia en
   * medio, el documento queda aprobado o pagado sin contabilizar. Repetirlo toma
   * una reserva sobre `updated_at`, así dos clics no crean dos asientos.
   */
  private async postMissingEntries(
    id: number,
    organization_id: number,
    userId: number | null,
  ): Promise<void> {
    const doc = await this.findDocOrThrow(id, organization_id);
    if (!(await this.missingSteps(doc)).length) return;
    if (!(await this.claimPosting(doc))) return;
    for (const step of await this.missingSteps(doc)) {
      await this.postStep(doc, step, userId);
    }
  }

  private async claimPosting(
    doc: Pick<VendorSupportDocument, 'id' | 'organization_id' | 'status'>,
  ): Promise<boolean> {
    const claimed = await this.prisma
      .withoutScope()
      .vendor_support_documents.updateMany({
        where: {
          id: doc.id,
          organization_id: doc.organization_id,
          status: doc.status,
          updated_at: { lt: new Date(Date.now() - POSTING_STALE_MS) },
        },
        data: { updated_at: new Date() },
      });
    return claimed.count === 1;
  }

  /** Contabiliza la aprobación o el pago y enlaza su asiento. */
  private async postStep(
    doc: VendorSupportDocument,
    step: SupportDocumentStep,
    userId: number | null,
  ): Promise<void> {
    const base = {
      expense_id: doc.id,
      organization_id: doc.organization_id,
      store_id: undefined,
      user_id: userId ?? undefined,
      // r8 H3: `expense_id` is this document's id, not an `expenses` row.
      expense_kind: EXPENSE_KIND,
    };
    if (step === 'approved') {
      await this.emitAccounting('expense.approved', {
        ...base,
        amount: Number(doc.total),
        support_document: {
          tax_amount: Number(doc.tax_amount ?? 0),
          withholding_breakdown: (doc.withholdings ??
            []) as unknown as WithholdingLine[],
        },
      });
    } else {
      await this.emitAccounting('expense.paid', {
        ...base,
        // Al proveedor se le paga el total menos lo que se le retuvo y menos
        // las notas de ajuste que ya bajaron la deuda.
        // Una aceptada sin aplicar no resta aquí: al aplicarse verá el documento
        // pagado y ese valor lo devuelve el proveedor.
        amount: (await this.acceptedAdjustments(doc))
          .filter((note) => note.snapshot.applied?.paid === false)
          .reduce(
            (left, note) => left.minus(note.snapshot.net_amount),
            new Prisma.Decimal(doc.total).minus(doc.withholding_amount ?? 0),
          )
          .toNumber(),
      });
    }
    const entry = await this.waitForEntry(doc, step);
    if (!entry) {
      this.logger.warn(
        `Vendor support document #${doc.id}: no accounting entry for ${step}; the listener may have skipped it (fiscal gate disabled or mapping missing).`,
      );
      return;
    }
    await this.prisma.withoutScope().vendor_support_documents.update({
      where: { id: doc.id },
      data:
        step === 'approved'
          ? { approved_journal_entry_id: entry.id }
          : { paid_journal_entry_id: entry.id },
    });
  }

  private async acceptedAdjustments(
    doc: Pick<VendorSupportDocument, 'id' | 'organization_id'>,
  ) {
    const notes = await loadAdjustments(
      this.prisma.withoutScope(),
      doc.organization_id,
      [doc.id],
    );
    return notes.filter(isAcceptedAdjustment);
  }

  async markPaid(id: number, userId: number | null) {
    const ctx = await this.requirePlatformContext();
    const accepted = await this.acceptedAdjustments({
      id,
      organization_id: ctx.organization_id,
    });
    // Una nota aceptada que no alcanzó a aplicarse (reinicio) va antes del pago.
    if (accepted.some((note) => !note.snapshot.applied)) {
      await this.withLockedDocument(id, ctx.organization_id, (tx, doc) =>
        applyAcceptedAdjustments(tx, doc),
      );
    }
    const claimed = await this.prisma
      .withoutScope()
      .vendor_support_documents.updateMany({
        where: { id, organization_id: ctx.organization_id, status: 'approved' },
        data: { status: 'paid', updated_at: new Date() },
      });
    const doc = await this.findDocOrThrow(id, ctx.organization_id);
    if (claimed.count !== 1) {
      if (doc.status === 'paid') return this.present(id, ctx.organization_id);
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        doc.status === 'void'
          ? 'Un documento soporte anulado no se puede marcar como pagado.'
          : 'Aprueba el documento soporte antes de marcarlo como pagado.',
      );
    }

    await this.postStep(doc, 'paid', userId);
    return this.present(id, ctx.organization_id);
  }

  async void(id: number, userId: number | null) {
    const ctx = await this.requirePlatformContext();
    const voided = await this.withLockedDocument(
      id,
      ctx.organization_id,
      async (tx, doc, outcome, transmission_id) => {
        if (doc.status === 'void') return null;
        const { void_blocked_reason } = vendorSupportActions(
          doc.status,
          outcome,
        );
        if (void_blocked_reason) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            void_blocked_reason,
          );
        }
        if (transmission_id) {
          // Sin enviar, rechazado o de prueba: el número queda cerrado, no se reutiliza.
          await tx.fiscal_transmissions.update({
            where: { id: transmission_id },
            data: { transmission_status: 'cancelled', updated_at: new Date() },
          });
        }
        await this.cancelTestAdjustments(tx, doc);
        await tx.vendor_support_documents.update({
          where: { id },
          data: { status: 'void', updated_at: new Date() },
        });
        return doc;
      },
    );

    // Solo se reversa lo que se alcanzó a contabilizar. Un asiento que entre
    // después (aprobación en curso o reintento) se reversa solo al registrarse:
    // `AutoEntryService.settleSupportDocumentEntry`.
    const was_paid = voided?.status === 'paid';
    if (
      voided &&
      voided.status !== 'pending' &&
      ((await this.findEntry(voided, 'approved')) ||
        (was_paid && (await this.findEntry(voided, 'paid'))))
    ) {
      await this.emitVoided(voided, was_paid, userId);
    } else if (!voided) {
      await this.postMissingReversals(id, ctx.organization_id, userId);
    }
    return this.present(id, ctx.organization_id);
  }

  /**
   * Aquí solo llega un documento que la DIAN no tiene, así que sus notas son
   * pruebas de Sandbox. Las que quedaron abiertas se cierran con él: si no,
   * frenarían el cierre del mes sin que se puedan ver.
   */
  private async cancelTestAdjustments(
    tx: Prisma.TransactionClient,
    doc: Pick<VendorSupportDocument, 'id' | 'organization_id'>,
  ): Promise<void> {
    const open = (
      await loadAdjustments(tx, doc.organization_id, [doc.id])
    ).filter(
      ({ outcome }) =>
        !['accepted', 'accepted_test', 'cancelled'].includes(outcome),
    );
    if (open.some(({ outcome }) => outcome === 'in_progress')) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'Hay una nota de ajuste enviándose a la DIAN. Espera el resultado.',
      );
    }
    for (const note of open) {
      await tx.fiscal_transmissions.update({
        where: { id: note.id },
        data: {
          transmission_status: 'cancelled',
          dian_status: 'not_applicable',
          updated_at: new Date(),
        },
      });
    }
  }

  private emitVoided(
    doc: EntryOwner,
    support_document_paid: boolean,
    userId: number | null,
  ): Promise<void> {
    return this.emitAccounting('expense.cancelled', {
      expense_id: doc.id,
      organization_id: doc.organization_id,
      store_id: undefined,
      amount: Number(doc.total),
      user_id: userId ?? undefined,
      expense_kind: EXPENSE_KIND,
      support_document_paid,
    });
  }

  /** Anular de nuevo uno ya anulado solo registra los reversos que falten. */
  private async postMissingReversals(
    id: number,
    organization_id: number,
    userId: number | null,
  ): Promise<void> {
    const doc = await this.findDocOrThrow(id, organization_id);
    const steps = (await this.missingReversals([doc])).get(id);
    if (!steps || !(await this.claimPosting(doc))) return;
    await this.emitVoided(doc, steps.includes('paid'), userId);
    if ((await this.missingReversals([doc])).size) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'No se pudo reversar en la contabilidad. Revisa que la contabilidad de Vendix esté activa y que el período actual esté abierto.',
      );
    }
  }

  async remove(id: number, userId: number | null) {
    const ctx = await this.requirePlatformContext();
    const doc = await this.findDocOrThrow(id, ctx.organization_id);

    if (doc.status !== 'pending') {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'Solo se puede eliminar un documento soporte pendiente.',
      );
    }

    // Condicionado al estado: si alguien lo aprobó mientras tanto, no se borra.
    const deleted = await this.prisma
      .withoutScope()
      .vendor_support_documents.deleteMany({
        where: {
          id: doc.id,
          organization_id: ctx.organization_id,
          status: 'pending',
        },
      });
    if (deleted.count !== 1) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'Solo se puede eliminar un documento soporte pendiente.',
      );
    }

    if (doc.pdf_s3_key) {
      try {
        await this.s3Service.deleteFile(doc.pdf_s3_key);
      } catch (error: any) {
        this.logger.warn(
          `Failed to delete S3 file ${doc.pdf_s3_key} for vendor support document #${id}: ${error?.message ?? error}`,
        );
      }
    }

    return { id: doc.id, deleted: true };
  }

  async uploadPdf(id: number, file: Express.Multer.File) {
    if (!file) {
      throw new VendixHttpException(
        ErrorCodes.MEDIA_FILE_REQUIRED_001,
        'PDF file is required (multipart field "file")',
      );
    }

    const contentType = file.mimetype?.toLowerCase();
    if (!contentType || !VENDOR_DOC_ACCEPTED_CONTENT_TYPES.has(contentType)) {
      throw new VendixHttpException(
        ErrorCodes.VALIDATION_FILE_TYPE,
        `Unsupported file type '${contentType}'. Only application/pdf is accepted.`,
      );
    }

    const ctx = await this.requirePlatformContext();
    const doc = await this.findDocOrThrow(id, ctx.organization_id);

    const originalName = (file.originalname || `document-${id}.pdf`)
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .slice(-120);
    const fileName = `${Date.now()}-${originalName}`;
    const key = `vendor-docs/${ctx.organization_id}/${id}/${fileName}`;

    const storedKey = await this.s3Service.uploadFile(
      file.buffer,
      key,
      contentType,
    );

    await this.prisma.withoutScope().vendor_support_documents.update({
      where: { id: doc.id },
      data: { pdf_s3_key: storedKey, updated_at: new Date() },
    });

    // El anterior se borra solo cuando el nuevo ya quedó guardado.
    if (doc.pdf_s3_key && doc.pdf_s3_key !== storedKey) {
      try {
        await this.s3Service.deleteFile(doc.pdf_s3_key);
      } catch (error: any) {
        this.logger.warn(
          `Failed to delete previous S3 file ${doc.pdf_s3_key} for vendor support document #${id}: ${error?.message ?? error}`,
        );
      }
    }
    return this.present(id, ctx.organization_id);
  }

  /** Enlace temporal del PDF que entregó el proveedor. */
  async getAttachment(id: number) {
    const ctx = await this.requirePlatformContext();
    const doc = await this.findDocOrThrow(id, ctx.organization_id);
    if (!doc.pdf_s3_key) {
      throw new VendixHttpException(
        ErrorCodes.SYS_NOT_FOUND_001,
        'Este documento soporte no tiene un PDF adjunto.',
      );
    }
    return { url: await this.s3Service.getPresignedUrl(doc.pdf_s3_key) };
  }

  /** Contabiliza sin frenar la operación: un fallo queda en la bandeja contable. */
  private async emitAccounting(
    event: 'expense.approved' | 'expense.paid' | 'expense.cancelled',
    payload: { expense_id: number; organization_id: number } & Record<
      string,
      unknown
    >,
  ): Promise<void> {
    try {
      await this.eventEmitter.emitAsync(event, payload);
    } catch (error: any) {
      this.logger.error(
        `${event} emission failed for vendor support document #${payload.expense_id}: ${error?.message ?? error}`,
        error?.stack,
      );
    }
  }

  private async waitForEntry(
    doc: EntryOwner,
    step: SupportDocumentStep,
  ): Promise<{ id: number } | null> {
    const maxAttempts = 4;
    const delayMs = 250;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const entry = await this.findEntry(doc, step);
      if (entry) return entry;
      if (attempt < maxAttempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    return null;
  }

  private async findEntry(
    doc: EntryOwner,
    step: SupportDocumentStep,
  ): Promise<{ id: number } | null> {
    for (const origin of supportDocumentEntryFilters(doc, step)) {
      const entry = await this.prisma
        .withoutScope()
        .accounting_entries.findFirst({
          where: { organization_id: doc.organization_id, ...origin },
          select: { id: true },
          orderBy: { id: 'desc' },
        });
      if (entry) return entry;
    }
    return null;
  }
}
