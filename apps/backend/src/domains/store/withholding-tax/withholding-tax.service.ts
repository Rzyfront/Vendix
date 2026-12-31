import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { withStoreVisibility } from '../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../common/helpers/store-visibility-context';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { resolveUvt } from '@common/services/uvt-resolver';
import {
  applyOfficialWithholding,
  isCivilDate,
  resolveOfficialFiscalTable,
} from '@common/services/official-fiscal-resolver';
import {
  fiscalIssueDate,
  localCivil,
  localDateString,
  resolveStoreTimezone,
  resolveStoreTimezoneOrDefault,
  zonedWallClockToUtc,
} from '@common/utils/store-timezone.util';
import { WithholdingCalculatorService } from './withholding-calculator.service';
import {
  SufferedOperationItem,
  WithholdingFlowService,
} from './withholding-flow.service';
import {
  CreateWithholdingConceptDto,
  UpdateWithholdingConceptDto,
  PreviewWithholdingDto,
  PreviewWithholdingItemDto,
  CalculationsQueryDto,
} from './dto';
import {
  WithholdingCertificateData,
  SufferedWithholdingCertificateData,
  EmployeeIncomeCertificateData,
  PurchaseWithholdingNotice,
} from './interfaces/withholding.interface';
import { LateWithholdingService } from './late-withholding.service';
import { writtenOffForOrder } from '../accounts-payable/utils/ap-order-payable.util';
import {
  WithholdingLine,
  WithholdingRoleValue,
  WithholdingTypeValue,
  buildWithholdingAccountRole,
} from 'src/common/interfaces/withholding-breakdown.interface';
import { deriveCounterpartyType } from './withholding-classification.util';
import { isLaborWithholdingConcept } from './labor-withholding-concept.util';
import { scaleBreakdownToTotal } from 'src/common/interfaces/tax-breakdown.interface';
import {
  assertEntityAccountCode,
  matchesEntityRule,
  normalizeAccountCode,
  withholdingConceptAccountRule,
} from '../accounting/shared/entity-account-code';
import { RETEFUENTE_ACCOUNT_BY_APPLIES_TO } from 'src/common/services/data/default-account-mappings.data';
import type { PlanAccount } from '../accounting/account-mappings/account-mapping-plan';
import {
  RETEFUENTE_PRACTICED_KEY,
  type MappingDecision,
} from '../accounting/account-mappings/account-mapping-resolver';
import {
  AccountMappingService,
  type ConfiguredMapping,
} from '../accounting/account-mappings/account-mapping.service';
import { SUPPORT_SETTLEMENT_KEY } from '../invoicing/support-documents/support-document-settlement.constants';

/**
 * r6 H2 — what happens to a retefuente concept left without an account of its
 * own: `AutoEntryService.resolveWithholdingLines` posts it on the auxiliary of
 * its `applies_to` judged by meaning (the same decision taken here, so it
 * ends in the suspense account with a notice), or on the retefuente mapping
 * when the merchant chose one. Never on «Compras» by number.
 */
const NO_OWN_ACCOUNT_TEXT =
  'el concepto queda sin cuenta propia: hasta que le elijas una, sus retenciones irán a Partidas por Clasificar (con aviso), o a la cuenta de retención en la fuente que elijas en Mapeos.';

/**
 * Fiscal scope STORE and no store in the request (several stores): the
 * mapping that governs the concept is the store's, which is unknown here.
 */
const NO_STORE_FOR_ACCOUNT_TEXT =
  'con contabilidad por tienda no se eligió una tienda, así que no se asignó una cuenta del sistema: el concepto queda sin cuenta propia; hasta que le elijas una, sus retenciones irán a Partidas por Clasificar (con aviso), o a la cuenta de retención en la fuente que elijas en Mapeos de cada tienda.';

const assertCivilDate = (value?: string): void => {
  if (value && !isCivilDate(value)) {
    throw new VendixHttpException(
      ErrorCodes.OFFICIAL_FISCAL_INVALID,
      'La fecha debe tener el formato AAAA-MM-DD.',
    );
  }
};

const sumAmounts = (values: Array<Prisma.Decimal | null>) =>
  values.reduce<Prisma.Decimal>(
    (total, value) => total.plus(value ?? 0),
    new Prisma.Decimal(0),
  );

const toMoney = (value: Prisma.Decimal) => value.toDecimalPlaces(2).toNumber();

const buildNotice = (
  notice: Partial<PurchaseWithholdingNotice>,
): PurchaseWithholdingNotice => ({
  status: 'none',
  amount: 0,
  paid_on_document: 0,
  paid_on_order: 0,
  purchase_balance: 0,
  has_adjustments: false,
  only_withholding_left: false,
  payment_deductions: [],
  ...notice,
});

@Injectable()
export class WithholdingTaxService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly calculator: WithholdingCalculatorService,
    private readonly event_emitter: EventEmitter2,
    private readonly fiscalScope: FiscalScopeService,
    private readonly fiscalGate: FiscalGateService,
    private readonly withholdingFlow: WithholdingFlowService,
    private readonly accountMappings: AccountMappingService,
    // Opcional solo para las specs que construyen con `new`; en la app siempre
    // se inyecta (mismo módulo).
    private readonly lateWithholding?: LateWithholdingService,
  ) {}

  // ===== Withholding Concepts CRUD =====

  /**
   * Conceptos de la organización. `rate` y `min_uvt_threshold` son siempre los
   * propios; `official` trae los que rigen en `on_date` ('YYYY-MM-DD', hoy si
   * falta) si el concepto sigue la tabla oficial (QUI-1208), o `null`.
   */
  async findAllConcepts(on_date?: string) {
    assertCivilDate(on_date);
    const concepts = await this.prisma.withholding_concepts.findMany({
      orderBy: { code: 'asc' },
    });
    if (!concepts.some((concept) => concept.official_code)) {
      return concepts.map((concept) => ({ ...concept, official: null }));
    }
    const effective = await applyOfficialWithholding(
      this.prisma,
      concepts,
      on_date || (await this.today()),
    );
    return effective.map(({ concept, rate, min_uvt_threshold, official }) => ({
      ...concept,
      official: official && {
        name: official.name,
        rate,
        min_uvt_threshold,
        effective_from: official.effective_from,
        source_ref: official.source_ref,
        source_url: official.source_url,
      },
    }));
  }

  // ===== Tabla oficial (QUI-1208) =====

  /**
   * Conceptos oficiales vigentes hoy que la organización puede seguir.
   * `may_change_self_withholding`: la autorretención de las ventas usa uno solo
   * de los conceptos activos de retefuente, sin mirar su operación
   * (`resolveSelf`), así que seguirlo puede cambiarla.
   */
  async findOfficialConcepts() {
    const table = await resolveOfficialFiscalTable(this.prisma, {
      kind: 'withholding',
      on_date: await this.today(),
    });
    const context = RequestContextService.getContext();
    const self_withholds =
      !!context?.organization_id &&
      (await this.withholdingFlow.selfWithholdsIncomeTax(
        context.organization_id,
        context.store_id,
      ));
    return [...table.values()].map(({ data, ...version }) => ({
      code: version.code,
      name: version.name,
      effective_from: version.effective_from,
      source_ref: version.source_ref,
      source_url: version.source_url,
      ...data,
      may_change_self_withholding:
        self_withholds && data.withholding_type === 'retefuente',
    }));
  }

  /**
   * La organización acepta seguir un concepto oficial, desde hoy y con sus
   * versiones futuras. Con `concept_id` lo sigue un concepto propio, que
   * conserva su tarifa para los documentos anteriores; sin él se crea uno.
   */
  async followOfficialConcept(official_code: string, concept_id?: number) {
    const since = await this.today();
    const official = (
      await resolveOfficialFiscalTable(this.prisma, {
        kind: 'withholding',
        on_date: since,
        codes: [official_code],
      })
    ).get(official_code);
    if (!official) {
      throw new VendixHttpException(
        ErrorCodes.OFFICIAL_FISCAL_NOT_FOUND,
        'Ese concepto oficial no está vigente.',
      );
    }
    const { data } = official;
    const link = {
      official_code,
      official_since: new Date(`${since}T00:00:00.000Z`),
    };

    if (concept_id !== undefined) {
      const concept = await this.findOneConcept(concept_id);
      if (
        // El motor nunca usa el laboral en una compra: seguirlo la dejaría sin retención.
        isLaborWithholdingConcept(concept) ||
        concept.withholding_type !== data.withholding_type ||
        concept.applies_to !== data.applies_to ||
        concept.supplier_type_filter !== data.supplier_type_filter
      ) {
        throw new VendixHttpException(
          ErrorCodes.OFFICIAL_FISCAL_INVALID,
          `«${concept.name}» no se aplica a la misma operación o proveedor que «${official.name}».`,
        );
      }
      // Aceptarlo de nuevo no mueve la fecha desde la que ya rige.
      if (concept.official_code === official_code) return concept;
      return this.prisma.withholding_concepts.update({
        where: { id: concept_id },
        data: link,
      });
    }

    // Por operación se practica UN solo concepto de cada tipo (la compra le dice
    // al motor si son bienes o servicios): otro de la misma operación
    // competiría con el que ya usa la organización y le cambiaría la retención.
    // El laboral es solo de nómina y no compite.
    const active = await this.prisma.withholding_concepts.findMany({
      where: {
        is_active: true,
        withholding_type: data.withholding_type,
        applies_to: data.applies_to,
        supplier_type_filter: data.supplier_type_filter,
      },
      orderBy: { id: 'asc' },
    });
    const rival = active.find((concept) => !isLaborWithholdingConcept(concept));
    if (rival) {
      throw new VendixHttpException(
        ErrorCodes.OFFICIAL_FISCAL_INVALID,
        `Ya usas «${rival.name}» para esta operación. Elígelo para que siga la tabla oficial, o desactívalo antes de crear otro.`,
      );
    }
    return this.createConcept(
      {
        code: official.code.slice(0, 30),
        name: official.name,
        rate: data.rate,
        min_uvt_threshold: data.min_uvt_threshold,
        applies_to: data.applies_to,
        supplier_type_filter: data.supplier_type_filter,
        withholding_type: data.withholding_type,
      },
      link,
    );
  }

  /** El concepto deja de seguir la tabla oficial y vuelve a sus valores. */
  async unfollowOfficialConcept(id: number) {
    await this.findOneConcept(id);
    return this.prisma.withholding_concepts.update({
      where: { id },
      data: { official_code: null, official_since: null },
    });
  }

  /** Fecha civil de hoy en la zona de la tienda (o de Colombia). */
  private async today(): Promise<string> {
    const timezone = await resolveStoreTimezoneOrDefault(
      this.prisma,
      RequestContextService.getContext()?.store_id,
    );
    return localDateString(new Date(), timezone);
  }

  async findOneConcept(id: number) {
    const concept = await this.prisma.withholding_concepts.findFirst({
      where: { id },
    });

    if (!concept) {
      throw new VendixHttpException(ErrorCodes.WHT_CONCEPT_NOT_FOUND);
    }

    return concept;
  }

  async createConcept(
    dto: CreateWithholdingConceptDto,
    official_link?: { official_code: string; official_since: Date },
  ) {
    const context = RequestContextService.getContext()!;
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: context.organization_id!,
        store_id: context.store_id ?? null,
      });

    // Check for duplicate code
    const existing = await this.prisma.withholding_concepts.findFirst({
      where: {
        accounting_entity_id: accounting_entity.id,
        code: dto.code,
      },
    });

    if (existing) {
      if (official_link && !existing.is_active) {
        throw new VendixHttpException(
          ErrorCodes.OFFICIAL_FISCAL_INVALID,
          `«${existing.name}» ya existe con ese código, pero está inactivo. Actívalo al editarlo y luego elige «Usar el valor oficial».`,
        );
      }
      throw new VendixHttpException(ErrorCodes.WHT_CONCEPT_DUPLICATE);
    }

    // H5: an active auxiliary of the withholder's liability, never a grouping
    // account. r5 H3: the branch must match the concept's type
    // (retefuente 2365, reteiva 2367, reteica 2368).
    const account_rule = withholdingConceptAccountRule(dto.withholding_type);
    let account_code = await assertEntityAccountCode(
      this.prisma,
      context.organization_id!,
      dto.account_code,
      account_rule,
    );
    // r9 H1: a retefuente concept saved without an account takes the 2365
    // auxiliary of its `applies_to` (honorarios 236515, servicios 236520,
    // arrendamientos 236530...), editable later. Left empty (→ mapping) when
    // that auxiliary is not usable in this entity's chart.
    const withholding_type = dto.withholding_type || 'retefuente';
    let account_notice: string | undefined;
    // r7 H4: who gave the account. A system account is validated by meaning
    // every time it posts (the plan can change after today's check).
    let account_origin: 'user' | 'system' = 'user';
    if (!account_code && withholding_type === 'retefuente') {
      const decided = await this.systemAccountForAppliesTo(
        context.organization_id!,
        accounting_entity.id,
        dto.applies_to,
        account_rule,
      );
      account_code = decided.code;
      account_notice = decided.notice;
      if (account_code) account_origin = 'system';
    }

    const created = await this.prisma.withholding_concepts.create({
      data: {
        organization_id: context.organization_id,
        accounting_entity_id: accounting_entity.id,
        code: dto.code,
        name: dto.name,
        rate: new Prisma.Decimal(dto.rate),
        min_uvt_threshold: new Prisma.Decimal(dto.min_uvt_threshold || 0),
        applies_to: dto.applies_to as any,
        supplier_type_filter: (dto.supplier_type_filter || 'any') as any,
        withholding_type: withholding_type as any,
        account_code,
        account_origin,
        ...official_link,
        is_active: dto.is_active ?? true,
      },
    });
    return account_notice ? { ...created, account_notice } : created;
  }

  /**
   * r9 H1 / S7 / r11 H1 — the account the SYSTEM gives a retefuente concept of
   * `applies_to` (honorarios 236515, servicios 236520…). The system code is a
   * number: it is only used when it means the concept in this plan (an
   * imported 2650 plan names 236520 «Comisiones»); else its single
   * equivalent, else no account of its own (the concept posts through the
   * withholding mapping, validated by the resolver) with a notice.
   */
  private async systemAccountForAppliesTo(
    organization_id: number,
    accounting_entity_id: number,
    applies_to: string | null | undefined,
    rule: ReturnType<typeof withholdingConceptAccountRule>,
  ): Promise<{ code: string | null; notice?: string }> {
    const default_code =
      RETEFUENTE_ACCOUNT_BY_APPLIES_TO[
        applies_to as keyof typeof RETEFUENTE_ACCOUNT_BY_APPLIES_TO
      ];
    if (!default_code) return { code: null };
    // The merchant's own retefuente mapping in Mapeos governs the concept:
    // writing the system auxiliary on it would silently override that choice.
    // It is read through the single mapping service, in the scope the posting
    // engine reads (fiscal scope + store), never with a filter of our own.
    let configured: ConfiguredMapping | null;
    try {
      configured = await this.accountMappings.configuredMapping(
        organization_id,
        RETEFUENTE_PRACTICED_KEY,
      );
    } catch (error) {
      // Fiscal scope STORE with several stores and no store in the request
      // (Organización → Retenciones): there is no single mapping to compare
      // with, so the system must not pick an account silently. The concept is
      // saved without an account of its own, with a notice (never a guess).
      if (error instanceof BadRequestException) {
        return { code: null, notice: NO_STORE_FOR_ACCOUNT_TEXT };
      }
      throw error;
    }
    if (configured?.origin === 'user') return { code: null };
    // r2 H3: missing, inactive or grouping is just another mismatch: the
    // equivalent search and the notice run the same way as for a foreign
    // meaning (never a silent empty account). The decision is the resolver's
    // (`decideInPlan` -> `decideMappingAccount`), the same one the engine takes.
    const decision = await this.accountMappings.decideInPlan(
      organization_id,
      accounting_entity_id,
      RETEFUENTE_PRACTICED_KEY,
      default_code,
      'system',
    );
    const decided = decision.account;
    if (decided && matchesEntityRule(decided.code, rule)) {
      if (decision.status === 'ok') return { code: decided.code };
      const lead = this.systemAccountLead(decision, default_code);
      return {
        code: decided.code,
        notice: `${lead}; se usó ${decided.code} «${decided.name}», su equivalente.`,
      };
    }
    const lead = this.systemAccountLead(decision, default_code);
    return { code: null, notice: `${lead}; ${NO_OWN_ACCOUNT_TEXT}` };
  }

  private systemAccountLead(
    decision: MappingDecision<PlanAccount>,
    code: string,
  ): string {
    const why = decision.reason_text ?? '';
    const structural =
      decision.reason === 'missing' ||
      decision.reason === 'inactive' ||
      decision.reason === 'not_postable';
    return structural
      ? `La cuenta del sistema ${code} no se puede usar en tu plan (${why})`
      : `La cuenta del sistema ${code} no corresponde en tu plan (${why})`;
  }

  /**
   * `unfollow_official`: suelta la tabla oficial aunque los valores pedidos
   * sean iguales a los propios guardados (Vex los compara con el oficial).
   */
  async updateConcept(
    id: number,
    dto: UpdateWithholdingConceptDto,
    options: { unfollow_official?: boolean } = {},
  ) {
    const current = await this.findOneConcept(id);

    const data: Prisma.withholding_conceptsUncheckedUpdateInput = {};
    type ConceptUpdate = Prisma.withholding_conceptsUncheckedUpdateInput;
    if (dto.code !== undefined) data.code = dto.code;
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.rate !== undefined) data.rate = new Prisma.Decimal(dto.rate);
    if (dto.min_uvt_threshold !== undefined)
      data.min_uvt_threshold = new Prisma.Decimal(dto.min_uvt_threshold);
    // Cambiar a mano lo que fija la tabla oficial (QUI-1208) deja el concepto
    // con sus propios valores. El formulario reenvía los que no cambiaron.
    // Se compara redondeado: la pantalla manda 3,5 / 100 = 0.035000000000000003.
    const changed = (next: number | undefined, own: unknown) =>
      next !== undefined && Math.abs(next - Number(own ?? 0)) > 1e-7;
    if (
      current.official_code &&
      (options.unfollow_official ||
        changed(dto.rate, current.rate) ||
        changed(dto.min_uvt_threshold, current.min_uvt_threshold) ||
        (dto.applies_to !== undefined && dto.applies_to !== current.applies_to) ||
        (dto.supplier_type_filter !== undefined &&
          dto.supplier_type_filter !== current.supplier_type_filter) ||
        (dto.withholding_type !== undefined &&
          dto.withholding_type !== current.withholding_type))
    ) {
      data.official_code = null;
      data.official_since = null;
    }
    if (dto.applies_to !== undefined) data.applies_to = dto.applies_to as ConceptUpdate['applies_to'];
    if (dto.supplier_type_filter !== undefined)
      data.supplier_type_filter =
        dto.supplier_type_filter as ConceptUpdate['supplier_type_filter'];
    if (dto.withholding_type !== undefined)
      data.withholding_type =
        dto.withholding_type as ConceptUpdate['withholding_type'];
    const effective_type = dto.withholding_type ?? current.withholding_type;
    // r1 H6: the account the system gave the concept for its previous
    // `applies_to` (default code or the equivalent it stored) follows a
    // change of `applies_to`: it is recalculated for the new one with the
    // same meaning check as on create. An account the merchant chose is kept.
    // The edit modals send the current account back: an unchanged account is
    // not a new choice of the merchant.
    const sent_account =
      dto.account_code === undefined
        ? undefined
        : (dto.account_code ?? '').trim() || null;
    let account_notice: string | undefined;
    let recalculated = false;
    if (
      (sent_account === undefined || sent_account === current.account_code) &&
      dto.applies_to !== undefined &&
      dto.applies_to !== current.applies_to &&
      effective_type === 'retefuente' &&
      current.account_code &&
      // r7 H4: an account the merchant chose is never recalculated.
      (current as { account_origin?: string }).account_origin !== 'user'
    ) {
      const organization_id = RequestContextService.getContext()!.organization_id!;
      const accounting_entity_id =
        current.accounting_entity_id ??
        (
          await this.fiscalScope.resolveAccountingEntityForFiscal({
            organization_id,
            store_id: RequestContextService.getContext()!.store_id ?? null,
          })
        ).id;
      const rule = withholdingConceptAccountRule(effective_type);
      const previous_default =
        RETEFUENTE_ACCOUNT_BY_APPLIES_TO[
          current.applies_to as keyof typeof RETEFUENTE_ACCOUNT_BY_APPLIES_TO
        ];
      const previous_system =
        current.account_code === previous_default
          ? previous_default
          : (
              await this.systemAccountForAppliesTo(
                organization_id,
                accounting_entity_id,
                current.applies_to,
                rule,
              )
            ).code;
      if (current.account_code === previous_system) {
        const decided = await this.systemAccountForAppliesTo(
          organization_id,
          accounting_entity_id,
          dto.applies_to,
          rule,
        );
        data.account_code = decided.code;
        data.account_origin = 'system';
        recalculated = true;
        account_notice =
          decided.notice ??
          (decided.code
            ? `La cuenta ${current.account_code} correspondía al tipo anterior; el concepto ahora usa ${decided.code}.`
            : `La cuenta ${current.account_code} correspondía al tipo anterior; ${NO_OWN_ACCOUNT_TEXT}`);
      }
    }
    // r5 H3: the account is checked against the EFFECTIVE type, so changing
    // only the type of a concept with its own account is checked too.
    // r7 H7: an unchanged account sent back by the edit modal is not
    // re-validated (an organization-wide concept edited from a store whose
    // plan lacks it), unless the type changes (r5 H3).
    const type_changed =
      dto.withholding_type !== undefined &&
      dto.withholding_type !== current.withholding_type;
    const account_unchanged =
      dto.account_code !== undefined &&
      normalizeAccountCode(dto.account_code) ===
        normalizeAccountCode(current.account_code);
    const account_to_check = recalculated
      ? undefined
      : dto.account_code !== undefined
        ? account_unchanged && !type_changed
          ? undefined
          : dto.account_code
        : dto.withholding_type !== undefined
          ? (current.account_code ?? null)
          : undefined;
    if (account_to_check !== undefined) {
      const checked = await assertEntityAccountCode(
        this.prisma,
        RequestContextService.getContext()!.organization_id!,
        account_to_check,
        withholdingConceptAccountRule(
          dto.withholding_type ?? current.withholding_type,
        ),
      );
      if (dto.account_code !== undefined) {
        data.account_code = checked;
        // r7 H4: a different account sent by the merchant is their choice;
        // the same account sent back by the edit modal keeps its origin.
        if ((checked ?? null) !== (current.account_code ?? null)) {
          data.account_origin = 'user';
        }
      }
    }
    if (
      !recalculated &&
      account_unchanged &&
      !type_changed &&
      data.account_code === undefined
    ) {
      data.account_code = normalizeAccountCode(dto.account_code);
    }
    if (dto.is_active !== undefined) data.is_active = dto.is_active;

    const updated = await this.prisma.withholding_concepts.update({
      where: { id },
      data,
    });
    return account_notice ? { ...updated, account_notice } : updated;
  }

  async deactivateConcept(id: number) {
    await this.findOneConcept(id);

    return this.prisma.withholding_concepts.update({
      where: { id },
      data: { is_active: false },
    });
  }

  // ===== UVT Values CRUD =====

  /**
   * UVT por año que usa la organización: la propia si la sobrescribió o la
   * oficial heredada (QUI-1207).
   */
  async findAllUvt() {
    const organization_id = RequestContextService.getContext()!.organization_id!;

    const [overrides, officials] = await Promise.all([
      this.prisma.uvt_values.findMany({
        where: { organization_id },
        select: { year: true },
      }),
      this.prisma.official_uvt_values.findMany({
        select: { year: true, value_cop: true },
      }),
    ]);
    const official_by_year = new Map(
      officials.map((row) => [row.year, Number(row.value_cop)]),
    );
    const years = [
      ...new Set([...overrides, ...officials].map((row) => row.year)),
    ].sort((a, b) => b - a);

    const values: Array<{
      year: number;
      value_cop: number;
      source: 'organization' | 'official';
      official_value_cop: number | null;
    }> = [];
    for (const year of years) {
      const uvt = await resolveUvt(this.prisma, { organization_id, year });
      if (!uvt || uvt.is_fallback) continue;
      values.push({
        year,
        value_cop: uvt.value,
        source: uvt.source,
        official_value_cop: official_by_year.get(year) ?? null,
      });
    }
    return values;
  }

  /**
   * Sobrescribe la UVT de un año para TODA la organización (fila general, sin
   * entidad contable). Las filas del mismo año de cualquier entidad contable se
   * alinean: con un NIT por tienda, el cliente con alcance no ve las de las
   * otras tiendas y esas seguirían calculando con el valor viejo. Por eso va
   * sin alcance y con `organization_id` explícito.
   */
  async createUvt(data: { year: number; value_cop: number }) {
    const organization_id = RequestContextService.getContext()!.organization_id!;
    const value_cop = new Prisma.Decimal(data.value_cop);
    const client = this.prisma.withoutScope();

    const alignAndFindGeneral = async () => {
      await client.uvt_values.updateMany({
        where: { organization_id, year: data.year },
        data: { value_cop, updated_at: new Date() },
      });
      return client.uvt_values.findFirst({
        where: { organization_id, accounting_entity_id: null, year: data.year },
      });
    };

    const general = await alignAndFindGeneral();
    if (general) return general;
    try {
      return await client.uvt_values.create({
        data: {
          organization_id,
          accounting_entity_id: null,
          year: data.year,
          value_cop,
        },
      });
    } catch (error) {
      // Otra persona guardó a la vez el primer valor del año: se corrige esa fila.
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      return alignAndFindGeneral();
    }
  }

  /**
   * Quita la sobrescritura del año en toda la organización (todas sus entidades
   * contables, ver `createUvt`): vuelve a heredar la oficial.
   */
  async removeUvt(year: number) {
    const organization_id = RequestContextService.getContext()!.organization_id!;
    const { count } = await this.prisma.withoutScope().uvt_values.deleteMany({
      where: { organization_id, year },
    });
    return { year, removed: count };
  }

  // ===== Withholding Calculation =====

  async calculateWithholding(
    amount: number,
    concept_code: string,
    supplier_type?: string,
  ) {
    const context = RequestContextService.getContext()!;

    const timezone = await resolveStoreTimezoneOrDefault(
      this.prisma,
      context.store_id,
    );
    const on_date = localDateString(new Date(), timezone);

    return this.calculator.calculateWithholding({
      amount,
      concept_code,
      supplier_type,
      organization_id: context.organization_id!,
      year: Number(on_date.slice(0, 4)),
      on_date,
    });
  }

  // ===== Withholding Preview (no persistence) =====

  /**
   * Read-only preview of the withholdings applicable to an operation, delegating
   * to the deterministic FLOW/resolver core (single source of truth). The cart
   * (POS sale / POP purchase) consumes this to show the user the withholding
   * that will be applied WITHOUT duplicating any legal logic.
   *
   * Tenant context (organization_id / store_id) is resolved from the request
   * context exactly like the other endpoints in this service — never trusted
   * from the client. Nothing is persisted here.
   */
  async previewWithholding(dto: PreviewWithholdingDto): Promise<{
    lines: Array<WithholdingLine & { concept_name?: string }>;
    total_withholding: number;
    /** Compra: conceptos que conviene revisar con el contador (QUI-1208). */
    review_concepts?: string[];
    /** Compra: mercancía sin retefuente por no haber concepto de «Compras». */
    missing_purchase_concept?: boolean;
  }> {
    const context = RequestContextService.getContext()!;

    // Fiscal gate (defense in depth): retefuente is an `accounting` subfeature.
    // When the tenant's accounting area is not ACTIVE/LOCKED, skip the fiscal
    // computation entirely and return an empty preview — never reach the UVT
    // lookup (which would otherwise throw WHT_UVT_NOT_FOUND on a non-fiscal
    // tenant). `isAreaEnabled` resolves store-vs-org by `fiscal_scope` and is
    // fail-closed. No throw here: a preview must degrade gracefully.
    const accountingActive = await this.fiscalGate.isAreaEnabled(
      context.organization_id!,
      context.store_id ?? null,
      'accounting',
    );
    if (!accountingActive) {
      return { lines: [], total_withholding: 0 };
    }

    const resolution =
      dto.role === 'practiced'
        ? await this.withholdingFlow.resolvePracticed({
            organization_id: context.organization_id!,
            store_id: context.store_id ?? null,
            supplier_id: dto.supplier_id ?? null,
            base: dto.base,
            ivaAmount: dto.ivaAmount,
            items: await this.purchaseItems(dto.items ?? []),
            year: dto.year,
            with_review: true,
          })
        : await this.withholdingFlow.resolveSufferedByOperation({
            organization_id: context.organization_id!,
            store_id: context.store_id ?? null,
            customer_id: dto.customer_id ?? null,
            // QUI-576: con `items` el preview agrupa bienes y servicios igual
            // que el cobro del POS. Sin `items`, un solo grupo (histórico):
            // ausente `product_type` ⇒ bucket `purchase` (bien), igual que
            // `prepared` o un ítem sin producto — misma regla que el flujo.
            items:
              dto.items && dto.items.length > 0
                ? dto.items.map((item) => ({
                    product_type: item.product_type ?? null,
                    base: item.base,
                    ivaAmount: item.ivaAmount ?? 0,
                  }))
                : [
                    {
                      product_type: dto.product_type ?? null,
                      base: dto.base,
                      ivaAmount: dto.ivaAmount ?? 0,
                    },
                  ],
            year: dto.year,
          });

    const total_withholding = resolution.lines.reduce(
      (sum, line) => sum + line.amount,
      0,
    );

    if (dto.role !== 'practiced') {
      return { lines: resolution.lines, total_withholding };
    }
    return {
      lines: await this.withConceptNames(
        context.organization_id!,
        resolution.lines,
      ),
      total_withholding,
      review_concepts: resolution.review_concepts ?? [],
      missing_purchase_concept: resolution.missing_purchase_concept ?? false,
    };
  }

  /** QUI-1422 — ver {@link PurchaseWithholdingNotice}. No guarda nada. */
  async getPurchaseNotice(
    purchase_order_id: number,
  ): Promise<PurchaseWithholdingNotice> {
    const context = RequestContextService.getContext()!;
    // Las compras cuya cuenta por pagar ve la tienda: las suyas y las de la
    // bodega central (`store_id` null), que el alcance de tienda no trae.
    // Nunca las de otra tienda ni las de otra organización.
    const unscoped = this.prisma.withoutScope();
    const order = await unscoped.purchase_orders.findFirst({
      where: {
        id: purchase_order_id,
        organization_id: context.organization_id!,
        location: {
          OR: [{ store_id: context.store_id ?? null }, { store_id: null }],
        },
      },
      select: {
        supplier_id: true,
        subtotal_amount: true,
        tax_amount: true,
        total_amount: true,
        payments: { select: { amount: true } },
        purchase_order_items: {
          select: {
            product_id: true,
            unit_cost: true,
            quantity_ordered: true,
            tax_amount: true,
          },
        },
      },
    });
    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.PO_FIND_001,
        `La orden de compra ${purchase_order_id} no existe.`,
        { purchase_order_id },
      );
    }
    // El saldo de la ORDEN: el de la cuenta por pagar puede ser de una
    // recepción parcial y no dice cuánto falta de toda la compra. Lo castigado
    // ya no se le paga al proveedor: la ventana de pago tampoco lo propone.
    const balance = new Prisma.Decimal(order.total_amount ?? 0)
      .minus(sumAmounts(order.payments.map((payment) => payment.amount)))
      .minus(await writtenOffForOrder(unscoped, purchase_order_id));
    // Van en todos los avisos: el pago descuenta también las aplazadas de otras
    // compras del proveedor, y de eso depende cuánto dinero sale.
    const payment = {
      purchase_balance: toMoney(balance),
      payment_deductions:
        (await this.lateWithholding?.paymentDeductions({
          organization_id: context.organization_id!,
          purchase_order_id,
          supplier_id: order.supplier_id,
        })) ?? [],
    };

    const [late, documents] = await Promise.all([
      this.lateNotice(purchase_order_id),
      this.prisma.invoices.findMany({
        where: {
          purchase_order_id,
          invoice_type: 'support_document',
          status: 'accepted',
        },
        select: { id: true, withholding_amount: true },
      }),
    ]);
    const ids = documents.map((document) => document.id);
    const payables = ids.length
      ? await this.prisma.accounts_payable.findMany({
          where: { source_type: 'support_document', source_id: { in: ids } },
          select: { source_id: true, paid_amount: true },
        })
      : [];
    const paid_on_document = toMoney(
      sumAmounts(payables.map((row) => row.paid_amount)),
    );
    // Sin retención por avisar, lo pagado por la otra cuenta sí importa.
    const without_withholding = buildNotice(
      paid_on_document > 0
        ? { status: 'paid_on_document', amount: paid_on_document, ...payment }
        : payment,
    );

    if (late) {
      return late.status === 'none'
        ? without_withholding
        : buildNotice({ ...late, paid_on_document, ...payment });
    }

    if (ids.length > 0) {
      // Un documento con sus efectos sin aplicar no tiene un valor definitivo.
      const pending = await unscoped.accounting_entry_failures.findFirst({
        where: {
          organization_id: context.organization_id!,
          source_type: SUPPORT_SETTLEMENT_KEY,
          source_id: { in: ids },
          resolved_at: null,
        },
        select: { id: true },
      });
      if (pending) return buildNotice({ status: 'unknown', ...payment });
      // QUI-1421 — la retención de estos documentos ya bajó el saldo de la
      // compra. Solo falta avisar la de los anteriores, con su propia cuenta.
      const separate = documents.filter((document) =>
        payables.some((row) => row.source_id === document.id),
      );
      if (separate.length === 0) return without_withholding;
      const notes = await this.prisma.invoices.findMany({
        where: {
          related_invoice_id: { in: separate.map((document) => document.id) },
          invoice_type: 'support_adjustment_note',
          status: 'accepted',
        },
        select: { withholding_amount: true },
      });
      const practiced = sumAmounts(
        separate.map((row) => row.withholding_amount),
      ).minus(sumAmounts(notes.map((row) => row.withholding_amount)));
      if (practiced.lessThanOrEqualTo(0)) return without_withholding;
      return buildNotice({
        status: 'practiced',
        amount: toMoney(practiced),
        paid_on_document,
        ...payment,
        has_adjustments: notes.length > 0,
      });
    }

    const base = Number(order.subtotal_amount ?? 0);
    if (!order.supplier_id || base <= 0) return without_withholding;
    const { total_withholding } = await this.previewWithholding({
      role: 'practiced',
      supplier_id: order.supplier_id,
      base,
      ivaAmount: Number(order.tax_amount ?? 0),
      items: order.purchase_order_items.map((item) => ({
        product_id: item.product_id,
        base: Number(item.unit_cost ?? 0) * item.quantity_ordered,
        ivaAmount: Number(item.tax_amount ?? 0),
      })),
    });
    if (total_withholding <= 0) return without_withholding;
    return buildNotice({
      status: 'estimated',
      amount: toMoney(new Prisma.Decimal(total_withholding)),
      ...payment,
      only_withholding_left: balance.lessThanOrEqualTo(total_withholding),
    });
  }

  /**
   * QUI-1422 — la cuenta por pagar de un documento soporte ya viene neta, pero
   * no descuenta lo pagado en la orden de la misma compra. Si la retención
   * quedó tardía nació por el total, y su pago tampoco la descuenta. No guarda
   * nada.
   */
  async getSupportDocumentNotice(
    invoice_id: number,
  ): Promise<PurchaseWithholdingNotice> {
    const document = await this.prisma.invoices.findFirst({
      where: { id: invoice_id, invoice_type: 'support_document' },
      select: { purchase_order_id: true },
    });
    if (!document) return buildNotice({ status: 'unknown' });
    if (!document.purchase_order_id) return buildNotice({});
    const [order, late] = await Promise.all([
      this.prisma.purchase_orders.findFirst({
        where: { id: document.purchase_order_id },
        select: { payments: { select: { amount: true } } },
      }),
      this.lateNotice(document.purchase_order_id),
    ]);
    if (!order) return buildNotice({ status: 'unknown' });
    const paid_on_order = toMoney(
      sumAmounts(order.payments.map((payment) => payment.amount)),
    );
    if (late && late.status !== 'none') {
      return buildNotice({ ...late, paid_on_order });
    }
    return paid_on_order > 0
      ? buildNotice({ status: 'paid_on_order', amount: paid_on_order })
      : buildNotice({});
  }

  /** Retención tardía de la compra; `null` si no tiene, `none` si ya se resolvió. */
  private async lateNotice(
    purchase_order_id: number,
  ): Promise<Pick<PurchaseWithholdingNotice, 'status' | 'amount'> | null> {
    const late = await this.prisma.late_withholdings.findFirst({
      where: { purchase_order_id },
      select: { status: true },
    });
    if (!late) return null;
    if (late.status !== 'pending') return { status: 'none', amount: 0 };
    // El mismo cálculo que hará el pago, y el que muestra la tarjeta de la orden.
    const pending = (
      (await this.lateWithholding?.list({ purchase_order_id })) ?? []
    ).find((row) => row.status === 'pending');
    if (!pending) return { status: 'unknown', amount: 0 };
    return pending.estimated_amount === 0
      ? { status: 'none', amount: 0 }
      : { status: 'late', amount: pending.estimated_amount ?? 0 };
  }

  /** Nombre de cada concepto, para mostrarlo en la compra. */
  private async withConceptNames(
    organization_id: number,
    lines: WithholdingLine[],
  ): Promise<Array<WithholdingLine & { concept_name?: string }>> {
    const ids = lines.flatMap((line) => (line.concept_id ? [line.concept_id] : []));
    if (ids.length === 0) return lines;
    const concepts = await this.prisma.withholding_concepts.findMany({
      where: { id: { in: ids }, organization_id },
      select: { id: true, name: true },
    });
    return lines.map((line) => ({
      ...line,
      concept_name: concepts.find((c) => c.id === line.concept_id)?.name,
    }));
  }

  /** Líneas de la compra con el tipo del catálogo, igual que al causarla. */
  private async purchaseItems(
    items: PreviewWithholdingItemDto[],
  ): Promise<SufferedOperationItem[]> {
    const ids = [
      ...new Set(items.flatMap((item) => (item.product_id ? [item.product_id] : []))),
    ];
    const products = ids.length
      ? await this.prisma.products.findMany({
          where: { id: { in: ids } },
          select: { id: true, product_type: true },
        })
      : [];
    const type_by_id = new Map<number, string | null>(
      products.map((p) => [p.id, p.product_type]),
    );
    return items.map((item) => ({
      product_type:
        type_by_id.get(item.product_id ?? 0) ?? item.product_type ?? null,
      base: item.base,
      ivaAmount: item.ivaAmount ?? 0,
    }));
  }

  // ===== Apply Withholding to Invoice =====

  async applyWithholding(
    invoice_id: number,
    concept_code: string,
    supplier_type?: string,
  ) {
    const context = RequestContextService.getContext()!;
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: context.organization_id!,
        store_id: context.store_id ?? null,
      });

    // Get the invoice to determine the base amount
    const invoice = await this.prisma.invoices.findFirst({
      where: { id: invoice_id },
      include: {
        supplier: {
          select: {
            id: true,
            name: true,
            tax_id: true,
            tax_regime: true,
            person_type: true,
          },
        },
      },
    });

    if (!invoice) {
      throw new VendixHttpException(
        ErrorCodes.WHT_CALCULATION_ERROR,
        'Invoice not found',
      );
    }

    const base_amount = Number(invoice.subtotal_amount || invoice.total_amount);

    // Un documento de un año anterior usa la UVT de su fecha, no la de hoy.
    const timezone = context.store_id
      ? await resolveStoreTimezone(this.prisma, context.store_id)
      : undefined;
    const on_date = fiscalIssueDate(invoice.issue_date, timezone);
    const year = Number(on_date.slice(0, 4));

    // Calculate withholding
    const result = await this.calculator.calculateWithholding({
      amount: base_amount,
      concept_code,
      supplier_type,
      organization_id: context.organization_id!,
      year,
      on_date,
    });

    if (!result.applies) {
      return { ...result, saved: false };
    }

    // Get the concept for the ID
    const concept = await this.prisma.withholding_concepts.findFirst({
      where: {
        accounting_entity_id: accounting_entity.id,
        code: concept_code,
        is_active: true,
      },
    });

    if (!concept) {
      throw new VendixHttpException(ErrorCodes.WHT_CONCEPT_NOT_FOUND);
    }

    const uvt_value_used = await this.calculator.getUvtValue(
      context.organization_id!,
      year,
    );

    // ----- Typed fields (A5) -----
    // Legacy `applyWithholding` is always PRACTICED (tenant buys from supplier).
    // The `role` / `withholding_type` / `counterparty_type` columns were added
    // in migration 20260609130300_add_withholding_calc_role_counterparty; the
    // legacy path now persists typed values to keep audit rows homogeneous with
    // the FLOW path (withholding-flow.service.persistWithholdingLines).
    const role: WithholdingRoleValue = 'practiced';
    const withholding_type = (result.withholding_type ??
      concept.withholding_type) as WithholdingTypeValue;
    const counterparty_type = invoice.supplier
      ? deriveCounterpartyType(
          invoice.supplier.tax_regime,
          invoice.supplier.person_type,
        )
      : null;

    // Save the calculation with typed fields
    const calculation = await this.prisma.withholding_calculations.create({
      data: {
        organization_id: context.organization_id,
        store_id: context.store_id || null,
        accounting_entity_id: accounting_entity.id,
        invoice_id,
        supplier_id: invoice.supplier_id || null,
        concept_id: concept.id,
        role,
        counterparty_type,
        withholding_type,
        base_amount: new Prisma.Decimal(base_amount),
        withholding_rate: new Prisma.Decimal(result.rate),
        withholding_amount: new Prisma.Decimal(result.withholding_amount),
        uvt_value_used: new Prisma.Decimal(uvt_value_used),
        year,
      },
    });

    // Build the typed withholding breakdown (single line — legacy path is one
    // concept per call). Reuse `scaleBreakdownToTotal` from the tax-breakdown
    // contract to ensure rounding-consistent totals with the scalar
    // `withholding_amount` (no-op for the single-line legacy case, but locks
    // the invariant: sum(breakdown.amount) === withholding_amount).
    const baseLine: WithholdingLine = {
      withholding_type,
      concept_code: concept.code,
      concept_id: concept.id,
      rate: result.rate,
      base: base_amount,
      amount: result.withholding_amount,
      role,
      account_role: buildWithholdingAccountRole(role, withholding_type),
      // Cuenta del CONCEPTO (personalizable en Retenciones). Sin ella, o si no
      // es una auxiliar activa, `AutoEntryService.resolveWithholdingLines` cae
      // al mapeo editable `account_role` (withholding.practiced.<tipo>_payable).
      // Antes se fijaba '2365' aquí: una cuenta de agrupación fuera del mapeo.
      account_code: concept.account_code ?? undefined,
    };
    const scaled = scaleBreakdownToTotal(
      [{ tax_type: 'withholding', tax_amount: baseLine.amount }],
      baseLine.amount,
    );
    const breakdown: WithholdingLine[] =
      scaled.length > 0
        ? [{ ...baseLine, amount: scaled[0].tax_amount }]
        : [baseLine];

    // Emit event for auto-entry creation (typed payload: role + type + counterparty
    // type + breakdown). The listener (`accounting-events.listener.ts:1016`) and
    // handler (`auto-entry.service.onWithholdingApplied:2763`) already accept
    // `withholding_breakdown: WithholdingLine[]` and route through
    // `resolveWithholdingLines` → typed mapping fallback chain.
    const net_amount = base_amount - result.withholding_amount;
    this.event_emitter.emit('withholding.applied', {
      organization_id: context.organization_id,
      store_id: context.store_id,
      accounting_entity_id: accounting_entity.id,
      invoice_id,
      role,
      withholding_type,
      counterparty_type,
      base_amount,
      withholding_amount: result.withholding_amount,
      net_amount,
      concept_name: result.concept_name,
      supplier_name: invoice.supplier?.name || 'N/A',
      withholding_breakdown: breakdown,
      user_id: context.user_id,
    });

    return {
      ...result,
      saved: true,
      calculation_id: calculation.id,
      net_amount,
    };
  }

  // ===== Calculations Audit List =====

  /**
   * Paginated audit list of persisted withholding calculations. Read-only:
   * supports the "Cálculos" tab in the Retenciones submodule so the user can
   * audit every withholding practiced/suffered (date, concept, counterparty,
   * invoice, base, rate and amount). Tenant scoping comes from the scoped
   * Prisma service; the month filter is resolved as a created_at range over
   * the requested (or current) year.
   */
  async findAllCalculations(query: CalculationsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.withholding_calculationsWhereInput = {};

    if (query.role) where.role = query.role;
    if (query.supplier_id) where.supplier_id = query.supplier_id;
    if (query.concept_id) where.concept_id = query.concept_id;

    if (query.month) {
      const range_year = query.year ?? new Date().getFullYear();
      where.created_at = {
        gte: new Date(range_year, query.month - 1, 1),
        lt: new Date(range_year, query.month, 1),
      };
    } else if (query.year) {
      where.year = query.year;
    }

    // F1 · T1.3 (R7): bajo ORGANIZATION la tienda solo ve sus retenciones.
    const scoped_where = withStoreVisibility(
      where,
      'withholding_calculations',
      await resolveStoreVisibilityContext(this.fiscalScope),
    );

    const [data, total] = await Promise.all([
      this.prisma.withholding_calculations.findMany({
        where: scoped_where,
        include: {
          concept: { select: { name: true, code: true } },
          supplier: { select: { id: true, name: true, tax_id: true } },
          customer: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              email: true,
            },
          },
          invoice: { select: { id: true, invoice_number: true } },
        },
        orderBy: { created_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.withholding_calculations.count({ where: scoped_where }),
    ]);

    return { data, total, page, limit };
  }

  // ===== Certificate Generation =====

  /**
   * Certificado de retención en la fuente PRACTICADA a un proveedor (art. 381
   * ET) — el tenant es el agente retenedor. `role` no se filtra explícitamente
   * porque la columna nace `@default(practiced)` (nunca null) y las filas
   * legacy sin FLOW ya persisten `practiced` (A5); filtrar por `supplier_id`
   * es suficiente y evita excluir filas antiguas por un filtro redundante.
   */
  async generateCertificate(
    supplier_id: number,
    year: number,
  ): Promise<WithholdingCertificateData> {
    const context = RequestContextService.getContext()!;
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: context.organization_id!,
        store_id: context.store_id ?? null,
      });

    // Get supplier info. Sin filtro de `state` a propósito: un cálculo de
    // retención sobre un documento histórico no puede fallar porque el
    // proveedor haya sido inactivado o archivado después.
    const supplier = await this.prisma.suppliers.findFirst({
      where: { id: supplier_id },
    });

    if (!supplier) {
      throw new VendixHttpException(
        ErrorCodes.WHT_CALCULATION_ERROR,
        'Supplier not found',
      );
    }

    // Get all calculations for this supplier in the given year
    const calculations = await this.prisma.withholding_calculations.findMany({
      where: {
        organization_id: context.organization_id,
        accounting_entity_id: accounting_entity.id,
        supplier_id,
        year,
        // Art. 381 certificate = withholdings the tenant PRACTICED; suffered
        // ones (a customer withheld the tenant) are never certified here.
        role: 'practiced',
      },
      include: {
        concept: { select: { code: true, name: true } },
      },
      orderBy: { created_at: 'asc' },
    });

    // Group by month
    const monthly_breakdown: Array<{
      month: number;
      concept: string;
      base: number;
      rate: number;
      amount: number;
    }> = [];

    let total_base = 0;
    let total_withheld = 0;

    for (const calc of calculations) {
      const month = calc.created_at
        ? new Date(calc.created_at).getMonth() + 1
        : 1;
      const base = Number(calc.base_amount);
      const amount = Number(calc.withholding_amount);
      const rate = Number(calc.withholding_rate);

      monthly_breakdown.push({
        month,
        concept: calc.concept?.name || 'N/A',
        base,
        rate,
        amount,
      });

      total_base += base;
      total_withheld += amount;
    }

    return {
      supplier_name: supplier.name,
      supplier_nit: supplier.tax_id || '',
      year,
      total_base: Math.round(total_base * 100) / 100,
      total_withheld: Math.round(total_withheld * 100) / 100,
      monthly_breakdown,
    };
  }

  /**
   * Certificado de retención "SUFRIDA" (art. 381 ET desde el lado del
   * retenido): un tercero (customer o supplier, según cómo haya operado como
   * agente retenedor sobre el tenant) practicó retención al tenant en una
   * venta. Reusa `withholding_calculations` con `role='suffered'` (mismo
   * origen que exógena 1003 — ver `exogenous-generator.service.ts:306`).
   *
   * Tolerante a filas históricas: si `withholding_type` viene null (fila
   * pre-A5/pre-FLOW sin tipar), se etiqueta "Retención" genérico en vez de
   * reventar — nunca se asume que todo el histórico está tipado.
   */
  async generateSufferedCertificate(
    counterparty_type: 'customer' | 'supplier',
    counterparty_id: number,
    year: number,
  ): Promise<SufferedWithholdingCertificateData> {
    const context = RequestContextService.getContext()!;

    let counterparty_name = '';
    let counterparty_nit = '';

    if (counterparty_type === 'customer') {
      // `users` getter on StorePrismaService returns the unscoped baseClient
      // (see vendix-prisma-scopes) — organization_id must be filtered
      // manually here to avoid leaking a customer's name across tenants.
      const customer = await this.prisma.users.findFirst({
        where: {
          id: counterparty_id,
          organization_id: context.organization_id,
        },
        select: {
          first_name: true,
          last_name: true,
          document_number: true,
        },
      });
      if (!customer) {
        throw new VendixHttpException(
          ErrorCodes.WHT_CALCULATION_ERROR,
          'Customer not found',
        );
      }
      counterparty_name =
        `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim();
      counterparty_nit = customer.document_number || '';
    } else {
      // Sin filtro de `state`: el certificado nombra a la contraparte de un
      // documento ya emitido, no elige un proveedor para operar.
      const supplier = await this.prisma.suppliers.findFirst({
        where: { id: counterparty_id },
        select: { name: true, tax_id: true },
      });
      if (!supplier) {
        throw new VendixHttpException(
          ErrorCodes.WHT_CALCULATION_ERROR,
          'Supplier not found',
        );
      }
      counterparty_name = supplier.name;
      counterparty_nit = supplier.tax_id || '';
    }

    // NOTE: no filtramos por `accounting_entity_id` aquí — las filas
    // persistidas por `WithholdingFlowService.persistWithholdingLines` desde
    // flujos POS/checkout pueden traerlo null (ver `ctx.accounting_entity_id
    // ?? null`, fuera del scope de este cambio). `withholding_calculations`
    // ya está scoped por tenant vía `StorePrismaService` (scoped_client), así
    // que `organization_id`/`store_id` son suficientes para el aislamiento —
    // exigir `accounting_entity_id` excluiría certificados legítimos.
    const calculations = await this.prisma.withholding_calculations.findMany({
      where: {
        organization_id: context.organization_id,
        role: 'suffered',
        year,
        ...(counterparty_type === 'customer'
          ? { customer_id: counterparty_id }
          : { supplier_id: counterparty_id }),
      },
      include: {
        concept: { select: { code: true, name: true } },
      },
      orderBy: { created_at: 'asc' },
    });

    const monthly_breakdown: SufferedWithholdingCertificateData['monthly_breakdown'] =
      [];
    let total_base = 0;
    let total_withheld = 0;

    for (const calc of calculations) {
      const month = calc.created_at
        ? new Date(calc.created_at).getMonth() + 1
        : 1;
      const base = Number(calc.base_amount);
      const amount = Number(calc.withholding_amount);
      const rate = Number(calc.withholding_rate);
      // Fallback tolerante: filas históricas sin `withholding_type` tipado
      // (pre-A5) no revientan el certificado, solo pierden el detalle del tipo.
      const withholding_type = calc.withholding_type || 'retefuente';

      monthly_breakdown.push({
        month,
        concept: calc.concept?.name || 'N/A',
        withholding_type,
        base,
        rate,
        amount,
      });

      total_base += base;
      total_withheld += amount;
    }

    return {
      counterparty_type,
      counterparty_name,
      counterparty_nit,
      year,
      total_base: Math.round(total_base * 100) / 100,
      total_withheld: Math.round(total_withheld * 100) / 100,
      monthly_breakdown,
    };
  }

  /**
   * Certificado de Ingresos y Retenciones (Formulario 220 DIAN) por empleado
   * y año gravable. Fuente: `payroll_items` del empleado en corridas cuyo
   * `period_end` cae en el año solicitado, filtrando SOLO estados
   * consolidados (nunca 'draft'/'rejected'/'cancelled' — mismo criterio que
   * `calculateSemesterRate`). Lee directamente `earnings.base_salary` /
   * `deductions.health` / `deductions.pension` / `deductions.retention`
   * (retefuente laboral, segregada a 236505 desde B1) ya persistidos —
   * nunca se recalcula nómina histórica.
   */
  async generateEmployeeCertificate(
    employee_id: number,
    year: number,
  ): Promise<EmployeeIncomeCertificateData> {
    const context = RequestContextService.getContext()!;
    const unscoped = this.prisma.withoutScope() as any;

    const employee = await unscoped.employees.findFirst({
      where: { id: employee_id, organization_id: context.organization_id },
      select: {
        first_name: true,
        last_name: true,
        document_type: true,
        document_number: true,
      },
    });

    if (!employee) {
      throw new VendixHttpException(
        ErrorCodes.WHT_CALCULATION_ERROR,
        'Employee not found',
      );
    }

    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: context.organization_id!,
        store_id: context.store_id ?? null,
      });

    const year_start = new Date(Date.UTC(year, 0, 1));
    const year_end = new Date(Date.UTC(year + 1, 0, 1));

    const payroll_items = await unscoped.payroll_items.findMany({
      where: {
        employee_id,
        accounting_entity_id: accounting_entity.id,
        payroll_run: {
          period_end: { gte: year_start, lt: year_end },
          status: {
            in: ['calculated', 'approved', 'sent', 'accepted', 'paid'],
          },
        },
      },
      select: {
        earnings: true,
        deductions: true,
        payroll_run: { select: { period_end: true } },
      },
      orderBy: { payroll_run: { period_end: 'asc' } },
    });

    const monthly_breakdown: EmployeeIncomeCertificateData['monthly_breakdown'] =
      [];
    let total_salaries = 0;
    let total_health_deduction = 0;
    let total_pension_deduction = 0;
    let total_withholding = 0;

    for (const item of payroll_items) {
      const period_end = item.payroll_run?.period_end
        ? new Date(item.payroll_run.period_end)
        : null;
      const month = period_end ? period_end.getUTCMonth() + 1 : 1;

      const earnings = (item.earnings ?? {}) as Record<string, any>;
      const deductions = (item.deductions ?? {}) as Record<string, any>;

      // Ingreso gravable del mes: base_salary + horas extra + bonos gravables
      // + comisiones (mismo criterio que EmployeeFiscalProfileService, no se
      // reinventa el cálculo del ingreso base).
      const overtime_total = Array.isArray(earnings.overtime)
        ? earnings.overtime.reduce(
            (sum: number, e: any) => sum + Number(e.amount || 0),
            0,
          )
        : 0;
      const bonuses_taxable_total = Array.isArray(earnings.bonuses)
        ? earnings.bonuses.reduce(
            (sum: number, b: any) => sum + Number(b.taxable || 0),
            0,
          )
        : 0;
      const commissions = Number(earnings.commissions || 0);
      const salary =
        Number(earnings.base_salary || 0) +
        overtime_total +
        bonuses_taxable_total +
        commissions;

      // Fallback tolerante: `deductions.retention` puede no existir en meses
      // muy antiguos previos a la retefuente laboral (o si el empleado no
      // tuvo retención ese mes) — se trata como 0, nunca revienta.
      const health_deduction = Number(deductions.health || 0);
      const pension_deduction = Number(deductions.pension || 0);
      const withholding = Number(deductions.retention || 0);

      monthly_breakdown.push({
        month,
        salary: Math.round(salary * 100) / 100,
        health_deduction: Math.round(health_deduction * 100) / 100,
        pension_deduction: Math.round(pension_deduction * 100) / 100,
        withholding: Math.round(withholding * 100) / 100,
      });

      total_salaries += salary;
      total_health_deduction += health_deduction;
      total_pension_deduction += pension_deduction;
      total_withholding += withholding;
    }

    const employer = await unscoped.accounting_entities.findFirst({
      where: { id: accounting_entity.id },
      select: { legal_name: true, name: true, tax_id: true },
    });

    return {
      employee_name:
        `${employee.first_name ?? ''} ${employee.last_name ?? ''}`.trim(),
      employee_document_type: employee.document_type || '',
      employee_document_number: employee.document_number || '',
      employer_name: employer?.legal_name || employer?.name || '',
      employer_nit: employer?.tax_id || '',
      year,
      total_salaries: Math.round(total_salaries * 100) / 100,
      total_health_deduction: Math.round(total_health_deduction * 100) / 100,
      total_pension_deduction: Math.round(total_pension_deduction * 100) / 100,
      total_withholding: Math.round(total_withholding * 100) / 100,
      monthly_breakdown,
    };
  }

  // ===== Stats =====

  async getStats() {
    const context = RequestContextService.getContext()!;
    // Año y mes de la tienda, no los del servidor (UTC).
    const timezone = await resolveStoreTimezoneOrDefault(
      this.prisma,
      context.store_id,
    );
    const { year: current_year, month } = localCivil(new Date(), timezone);
    const start_of_month = zonedWallClockToUtc(
      current_year,
      month,
      1,
      0,
      0,
      0,
      0,
      timezone,
    );
    const visible = withStoreVisibility(
      {},
      'withholding_calculations',
      await resolveStoreVisibilityContext(this.fiscalScope),
    );

    const [
      active_concepts,
      current_uvt,
      monthly_withholdings,
      yearly_withholdings,
    ] = await Promise.all([
      this.prisma.withholding_concepts.count({
        where: { is_active: true },
      }),
      resolveUvt(this.prisma, {
        organization_id: context.organization_id!,
        year: current_year,
      }),
      this.prisma.withholding_calculations.aggregate({
        where: {
          ...visible,
          year: current_year,
          role: 'practiced',
          created_at: { gte: start_of_month },
        },
        _sum: { withholding_amount: true, base_amount: true },
        _count: true,
      }),
      this.prisma.withholding_calculations.aggregate({
        where: {
          ...visible,
          year: current_year,
          role: 'practiced',
        },
        _sum: { withholding_amount: true, base_amount: true },
        _count: true,
      }),
    ]);

    return {
      active_concepts,
      current_uvt_value: current_uvt?.value ?? null,
      // Año al que pertenece el valor: el anterior si falta el del año en curso.
      current_uvt_year: current_uvt?.year_used ?? null,
      current_uvt_source: current_uvt?.source ?? null,
      current_uvt_is_fallback: current_uvt?.is_fallback ?? false,
      monthly: {
        total_withheld: Number(
          monthly_withholdings._sum.withholding_amount || 0,
        ),
        total_base: Number(monthly_withholdings._sum.base_amount || 0),
        count: monthly_withholdings._count,
      },
      yearly: {
        total_withheld: Number(
          yearly_withholdings._sum.withholding_amount || 0,
        ),
        total_base: Number(yearly_withholdings._sum.base_amount || 0),
        count: yearly_withholdings._count,
      },
    };
  }
}
