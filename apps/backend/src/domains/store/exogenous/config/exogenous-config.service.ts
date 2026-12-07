import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  DEFAULT_MINOR_AMOUNT_BASIS,
  ExogenousDataSource,
  ExogenousMatchType,
  ExogenousMovement,
  ExogenousRuleDto,
  UpdateConceptRulesDto,
  UpdateMinorAmountBasisDto,
} from './exogenous-config.dto';

/**
 * Copia de la empresa: siempre una entidad fiscal (NIT) de una organización
 * (A1 · DT-26). Toda lectura y escritura filtra por las dos (RF0.2).
 */
export interface ExogenousConfigContext {
  organization_id: number;
  accounting_entity_id: number;
  user_id?: number | null;
}

/** Regla tal como se guarda y como queda en el historial. */
export interface ExogenousRuleSnapshot {
  column_code: string;
  source: ExogenousDataSource;
  account_pattern: string | null;
  match_type: ExogenousMatchType;
  exclude: boolean;
  movement: ExogenousMovement | null;
  source_field: string | null;
}

export interface TemplateColumn {
  code: string;
  name: string;
  /** EXO-T0: pago o abono que cuenta para el tope de cuantías menores. */
  counts_for_minor_amount?: boolean;
}

export interface ConceptTemplate {
  concept_code: string;
  name: string;
  default_source: ExogenousDataSource;
  alternative_source: ExogenousDataSource | null;
  default_rules: unknown;
  sort_order: number;
}

export interface FormatTemplate {
  id: number;
  fiscal_year: number;
  format_code: string;
  version: number;
  format_version: string;
  name: string;
  dian_resolution: string;
  columns: unknown;
  concepts: ConceptTemplate[];
}

/** FF3: regla del año de origen que la plantilla del año destino no admite. */
export interface ExogenousCopySkippedRule {
  format_code: string;
  concept_code: string;
  column_code: string;
  reason: string;
}

/** FF3: resultado de copiar la configuración de un año a otro. */
export interface ExogenousCopyResult {
  source_year: number;
  target_year: number;
  copied: Array<{ format_code: string; created: boolean; version: number }>;
  skipped_formats: Array<{ format_code: string; reason: string }>;
  skipped_rules: ExogenousCopySkippedRule[];
}

type StoredRule = ExogenousRuleSnapshot & {
  concept_code: string;
  sort_order?: number;
};

const SOURCE_LABEL: Record<ExogenousDataSource, string> = {
  ACCOUNTING: 'Contabilidad',
  PAYROLL: 'Nómina',
};

/**
 * FF1 (R1, R2 · DT-49, R4 · DT-51; RF1.1, RF1.2, RF2.1, RF4.1, RF0.2).
 *
 * Modelo de la configuración de formatos de exógena por año gravable:
 * - La plantilla oficial (`exogenous_format_templates`, `is_system`) la publica
 *   Vendix por año y nunca se edita: un cambio publica una versión nueva.
 *   Única excepción registrada: la migración 20270209090100 agregó la clave
 *   `counts_for_minor_amount` a columnas de 1001/1007/1008/1009 del año 2026,
 *   versión 1 (metadato aditivo de cálculo; códigos, nombres y orden de las
 *   columnas no cambiaron). Ya está aplicada y no se revierte: revertirla
 *   sería otra edición de datos publicados. Desde ahí, cualquier ajuste a una
 *   plantilla publicada va en una versión nueva.
 * - Cada entidad fiscal trabaja sobre su copia (`exogenous_configs`) por año y
 *   formato. Cada cambio sube `version` y deja antes/después en el historial
 *   (`exogenous_config_audit`), que solo recibe inserciones.
 *
 * FF3 (QUI-1110): copiar de otro año y restaurar los valores por defecto,
 * siempre con rastro en el historial. Vista previa y generación, FF2/FF4.
 */
@Injectable()
export class ExogenousConfigService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  /** Plantillas publicadas del año, en su última versión por formato. */
  async listTemplates(fiscal_year: number): Promise<FormatTemplate[]> {
    const rows = (await this.prisma.exogenous_format_templates.findMany({
      where: { fiscal_year, is_system: true },
      include: { concepts: { orderBy: { sort_order: 'asc' } } },
      orderBy: [{ format_code: 'asc' }, { version: 'desc' }],
    })) as unknown as FormatTemplate[];

    const latest = new Map<string, FormatTemplate>();
    for (const row of rows) {
      const current = latest.get(row.format_code);
      if (!current || row.version > current.version) {
        latest.set(row.format_code, row);
      }
    }
    return [...latest.values()].sort((a, b) =>
      a.format_code.localeCompare(b.format_code),
    );
  }

  async listConfigs(ctx: ExogenousConfigContext, fiscal_year: number) {
    return this.prisma.exogenous_configs.findMany({
      where: {
        organization_id: ctx.organization_id,
        accounting_entity_id: ctx.accounting_entity_id,
        fiscal_year,
      },
      include: {
        template: {
          select: {
            version: true,
            format_version: true,
            name: true,
            dian_resolution: true,
          },
        },
      },
      orderBy: { format_code: 'asc' },
    });
  }

  async getConfig(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
  ) {
    const config = await this.findConfigOrThrow(ctx, fiscal_year, format_code);
    const rules = await this.prisma.exogenous_config_rules.findMany({
      where: { config_id: config.id },
      orderBy: [{ concept_code: 'asc' }, { sort_order: 'asc' }],
    });
    return { ...config, rules };
  }

  /** Crea la copia de la entidad desde la última plantilla publicada del año. */
  async createFromTemplate(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
  ) {
    const template = (await this.prisma.exogenous_format_templates.findFirst({
      where: { fiscal_year, format_code, is_system: true },
      include: { concepts: { orderBy: { sort_order: 'asc' } } },
      orderBy: { version: 'desc' },
    })) as unknown as FormatTemplate | null;
    if (!template) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_TEMPLATE_NOT_FOUND);
    }

    const existing = await this.prisma.exogenous_configs.findFirst({
      where: {
        organization_id: ctx.organization_id,
        accounting_entity_id: ctx.accounting_entity_id,
        fiscal_year,
        format_code,
      },
    });
    if (existing) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_CONFIG_EXISTS);
    }

    const rules = template.concepts.flatMap((concept) =>
      this.templateRules(concept).map((rule, index) => ({
        concept_code: concept.concept_code,
        sort_order: index,
        ...rule,
      })),
    );

    try {
      return await this.prisma.$transaction(async (tx: any) => {
        const config = await tx.exogenous_configs.create({
          data: {
            organization_id: ctx.organization_id,
            accounting_entity_id: ctx.accounting_entity_id,
            fiscal_year,
            format_code,
            template_id: template.id,
            version: 1,
            created_by_user_id: ctx.user_id ?? null,
            updated_by_user_id: ctx.user_id ?? null,
          },
        });
        if (rules.length > 0) {
          await tx.exogenous_config_rules.createMany({
            data: rules.map((rule) => ({ config_id: config.id, ...rule })),
          });
        }
        await tx.exogenous_config_audit.create({
          data: {
            config_id: config.id,
            organization_id: ctx.organization_id,
            accounting_entity_id: ctx.accounting_entity_id,
            config_version: config.version,
            action: 'CREATE_FROM_TEMPLATE',
            after: {
              template: {
                version: template.version,
                format_version: template.format_version,
                dian_resolution: template.dian_resolution,
              },
              rules: rules.map(({ concept_code, sort_order, ...rule }) => ({
                concept_code,
                ...rule,
              })),
            },
            user_id: ctx.user_id ?? null,
          },
        });
        return config;
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.EXOGENOUS_CONFIG_EXISTS);
      }
      throw error;
    }
  }

  /**
   * Reemplaza las reglas de un concepto de la copia. Sube la versión y deja
   * las reglas de antes y de después en el historial.
   */
  async updateConcept(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
    concept_code: string,
    dto: UpdateConceptRulesDto,
  ) {
    const config = await this.findConfigOrThrow(ctx, fiscal_year, format_code);
    const rules = this.normalizeConceptRules(config, concept_code, dto.rules);
    return this.replaceConceptRules(ctx, config.id, concept_code, rules, 'UPDATE_CONCEPT');
  }

  /**
   * EXO-T0: cambia cómo se mide el tope de cuantías menores del formato. Sube
   * la versión y deja el valor de antes y de después en el historial.
   */
  async updateMinorAmountBasis(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
    dto: UpdateMinorAmountBasisDto,
  ) {
    const config = await this.findConfigOrThrow(ctx, fiscal_year, format_code);
    return this.prisma.$transaction(async (tx: any) => {
      // Bloquea la fila antes de leer el valor anterior (ver updateConcept).
      const updated = await tx.exogenous_configs.update({
        where: { id: config.id },
        data: {
          version: { increment: 1 },
          minor_amount_basis: dto.minor_amount_basis,
          updated_by_user_id: ctx.user_id ?? null,
          updated_at: new Date(),
        },
      });
      await tx.exogenous_config_audit.create({
        data: {
          config_id: config.id,
          organization_id: ctx.organization_id,
          accounting_entity_id: ctx.accounting_entity_id,
          config_version: updated.version,
          action: 'UPDATE_MINOR_AMOUNT_BASIS',
          concept_code: null,
          before: { minor_amount_basis: config.minor_amount_basis ?? null },
          after: { minor_amount_basis: dto.minor_amount_basis },
          user_id: ctx.user_id ?? null,
        },
      });
      return updated;
    });
  }

  /**
   * FF3 (QUI-1110): restaura un concepto a las reglas sugeridas por la
   * plantilla de la configuración. Solo toca ese concepto y deja rastro.
   */
  async restoreConcept(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
    concept_code: string,
  ) {
    const config = await this.findConfigOrThrow(ctx, fiscal_year, format_code);
    const template = config.template as unknown as FormatTemplate;
    const concept = template.concepts.find((c) => c.concept_code === concept_code);
    if (!concept) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_CONCEPT_NOT_IN_TEMPLATE);
    }
    return this.replaceConceptRules(
      ctx,
      config.id,
      concept_code,
      this.templateRules(concept),
      'RESTORE_CONCEPT',
    );
  }

  /**
   * FF3 (QUI-1110): restaura el formato completo a la última plantilla
   * publicada del año: reglas sugeridas y tope de cuantías menores por
   * defecto. Sube la versión y deja antes/después en el historial.
   */
  async restoreFormat(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
  ) {
    const config = await this.findConfigOrThrow(ctx, fiscal_year, format_code);
    const template = await this.latestTemplate(fiscal_year, format_code);
    if (!template) {
      throw new VendixHttpException(
        ErrorCodes.EXOGENOUS_TEMPLATE_NOT_FOUND,
        `Vendix aún no publica la plantilla del formato ${format_code} para ${fiscal_year}.`,
      );
    }
    const rules = this.templateFormatRules(template);
    const previous_template = config.template as unknown as FormatTemplate;

    return this.prisma.$transaction(async (tx: any) => {
      // Bloquea la fila antes de leer las reglas de antes (ver updateConcept).
      const updated = await tx.exogenous_configs.update({
        where: { id: config.id },
        data: {
          version: { increment: 1 },
          template_id: template.id,
          minor_amount_basis: DEFAULT_MINOR_AMOUNT_BASIS,
          updated_by_user_id: ctx.user_id ?? null,
          updated_at: new Date(),
        },
      });
      const before = await this.replaceAllRules(tx, config.id, rules);
      await tx.exogenous_config_audit.create({
        data: {
          config_id: config.id,
          organization_id: ctx.organization_id,
          accounting_entity_id: ctx.accounting_entity_id,
          config_version: updated.version,
          action: 'RESTORE_FORMAT',
          concept_code: null,
          before: {
            template_version: previous_template?.version ?? null,
            minor_amount_basis: config.minor_amount_basis ?? null,
            rules: before,
          },
          after: {
            template: this.templateInfo(template),
            minor_amount_basis: DEFAULT_MINOR_AMOUNT_BASIS,
            rules: rules.map(({ sort_order, ...rule }) => rule),
          },
          user_id: ctx.user_id ?? null,
        },
      });
      return updated;
    });
  }

  /**
   * FF3 (QUI-1110): copia la configuración de `source_year` a `target_year`
   * para cada formato configurado en el origen. Cada año sigue siendo una
   * copia independiente: el origen no cambia y lo copiado se puede editar sin
   * afectarlo. Si el destino ya tenía configuración, sus reglas se reemplazan
   * y el antes queda en el historial.
   *
   * - El año destino debe tener plantilla publicada por Vendix; si no, bloquea.
   * - Las reglas que la plantilla destino no admite (concepto o columna
   *   retirados, fuente no permitida) se omiten y se informan.
   * - Un concepto nuevo en la plantilla destino toma sus reglas sugeridas.
   */
  async copyFromYear(
    ctx: ExogenousConfigContext,
    target_year: number,
    source_year: number,
  ): Promise<ExogenousCopyResult> {
    if (target_year === source_year) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_COPY_SAME_YEAR);
    }
    const templates = await this.listTemplates(target_year);
    if (templates.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.EXOGENOUS_TEMPLATE_NOT_FOUND,
        `Vendix aún no publica las plantillas de exógena del año ${target_year}. Cuando las publique podrás copiar tu configuración.`,
      );
    }
    const sources = await this.prisma.exogenous_configs.findMany({
      where: {
        organization_id: ctx.organization_id,
        accounting_entity_id: ctx.accounting_entity_id,
        fiscal_year: source_year,
      },
      orderBy: { format_code: 'asc' },
    });
    if (sources.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.EXOGENOUS_COPY_SOURCE_EMPTY,
        `El año ${source_year} no tiene formatos configurados para copiar.`,
      );
    }

    const by_format = new Map(templates.map((t) => [t.format_code, t]));
    const skipped_formats: ExogenousCopyResult['skipped_formats'] = [];
    const skipped_rules: ExogenousCopySkippedRule[] = [];
    const plans: Array<{
      template: FormatTemplate;
      minor_amount_basis: string | null;
      rules: StoredRule[];
      skipped: ExogenousCopySkippedRule[];
    }> = [];

    for (const source of sources) {
      const template = by_format.get(source.format_code);
      if (!template) {
        skipped_formats.push({
          format_code: source.format_code,
          reason: `Vendix aún no publica la plantilla del formato ${source.format_code} para ${target_year}.`,
        });
        continue;
      }
      const full = await this.findConfigOrThrow(ctx, source_year, source.format_code);
      const source_rules = (await this.prisma.exogenous_config_rules.findMany({
        where: { config_id: full.id },
        orderBy: [{ concept_code: 'asc' }, { sort_order: 'asc' }],
      })) as unknown as StoredRule[];
      const mapped = this.mapRulesToTemplate(
        template,
        full.template as unknown as FormatTemplate,
        source_rules,
        target_year,
      );
      plans.push({
        template,
        minor_amount_basis: full.minor_amount_basis ?? null,
        rules: mapped.rules,
        skipped: mapped.skipped,
      });
      skipped_rules.push(...mapped.skipped);
    }

    if (plans.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.EXOGENOUS_TEMPLATE_NOT_FOUND,
        `Ninguno de los formatos de ${source_year} tiene plantilla publicada por Vendix para ${target_year}.`,
      );
    }

    try {
      return await this.prisma.$transaction(async (tx: any) => {
        const copied: ExogenousCopyResult['copied'] = [];
        for (const plan of plans) {
          const format_code = plan.template.format_code;
          const existing = await tx.exogenous_configs.findFirst({
            where: {
              organization_id: ctx.organization_id,
              accounting_entity_id: ctx.accounting_entity_id,
              fiscal_year: target_year,
              format_code,
            },
          });
          let config: { id: number; version: number };
          let before: Record<string, unknown> | null = null;
          if (existing) {
            config = await tx.exogenous_configs.update({
              where: { id: existing.id },
              data: {
                version: { increment: 1 },
                template_id: plan.template.id,
                ...(plan.minor_amount_basis
                  ? { minor_amount_basis: plan.minor_amount_basis }
                  : {}),
                updated_by_user_id: ctx.user_id ?? null,
                updated_at: new Date(),
              },
            });
            before = {
              minor_amount_basis: existing.minor_amount_basis ?? null,
              rules: await this.replaceAllRules(tx, existing.id, plan.rules),
            };
          } else {
            config = await tx.exogenous_configs.create({
              data: {
                organization_id: ctx.organization_id,
                accounting_entity_id: ctx.accounting_entity_id,
                fiscal_year: target_year,
                format_code,
                template_id: plan.template.id,
                version: 1,
                ...(plan.minor_amount_basis
                  ? { minor_amount_basis: plan.minor_amount_basis }
                  : {}),
                created_by_user_id: ctx.user_id ?? null,
                updated_by_user_id: ctx.user_id ?? null,
              },
            });
            await this.replaceAllRules(tx, config.id, plan.rules);
          }
          await tx.exogenous_config_audit.create({
            data: {
              config_id: config.id,
              organization_id: ctx.organization_id,
              accounting_entity_id: ctx.accounting_entity_id,
              config_version: config.version,
              action: 'COPY_FROM_YEAR',
              concept_code: null,
              before,
              after: {
                source_year,
                template: this.templateInfo(plan.template),
                minor_amount_basis: plan.minor_amount_basis,
                rules: plan.rules.map(({ sort_order, ...rule }) => rule),
                skipped_rules: plan.skipped,
              },
              user_id: ctx.user_id ?? null,
            },
          });
          copied.push({ format_code, created: !existing, version: config.version });
        }
        return { source_year, target_year, copied, skipped_formats, skipped_rules };
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.EXOGENOUS_CONFIG_EXISTS);
      }
      throw error;
    }
  }

  /**
   * Historial de la copia: quién, cuándo y qué cambió (más reciente primero).
   * «Quién» va como nombre legible en `user_name` (RF4.1 · R9 · DT-68): la
   * pantalla no debe resolver ni mostrar el id del usuario.
   */
  async getHistory(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
  ) {
    const config = await this.findConfigOrThrow(ctx, fiscal_year, format_code);
    const rows = await this.prisma.exogenous_config_audit.findMany({
      where: {
        config_id: config.id,
        organization_id: ctx.organization_id,
        accounting_entity_id: ctx.accounting_entity_id,
      },
      orderBy: { created_at: 'desc' },
    });
    const user_ids = [
      ...new Set(
        rows
          .map((row) => row.user_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    ];
    const users = user_ids.length
      ? await this.prisma.users.findMany({
          where: { id: { in: user_ids } },
          select: { id: true, first_name: true, last_name: true, username: true },
        })
      : [];
    const names = new Map(
      users.map((u) => [
        u.id,
        `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.username,
      ]),
    );
    return rows.map((row) => ({
      ...row,
      user_name: row.user_id == null ? null : (names.get(row.user_id) ?? null),
    }));
  }

  /**
   * FV5 (TV5): valida y normaliza las reglas de un concepto contra la
   * plantilla de la configuración, sin escribir. Es la misma validación que
   * aplica `updateConcept`; la vista previa de Vex la usa para no tener una
   * segunda versión de las reglas.
   */
  normalizeConceptRules(
    config: { template: unknown },
    concept_code: string,
    rules: ExogenousRuleDto[],
  ): ExogenousRuleSnapshot[] {
    const template = config.template as FormatTemplate;
    const concept = template.concepts.find(
      (c) => c.concept_code === concept_code,
    );
    if (!concept) {
      throw new VendixHttpException(
        ErrorCodes.EXOGENOUS_CONCEPT_NOT_IN_TEMPLATE,
      );
    }
    return this.normalizeRules(template, concept, rules);
  }

  /**
   * Reemplaza las reglas de un concepto dentro de una transacción. Sube la
   * versión primero: bloquea la fila de la configuración y un guardado
   * simultáneo espera a que este confirme y luego lee sus reglas. Sin este
   * orden, en READ COMMITTED el segundo `deleteMany` no ve lo que insertó el
   * primero y las dos tandas de reglas quedan mezcladas.
   */
  private replaceConceptRules(
    ctx: ExogenousConfigContext,
    config_id: number,
    concept_code: string,
    rules: ExogenousRuleSnapshot[],
    action: 'UPDATE_CONCEPT' | 'RESTORE_CONCEPT',
  ) {
    return this.prisma.$transaction(async (tx: any) => {
      const updated = await tx.exogenous_configs.update({
        where: { id: config_id },
        data: {
          version: { increment: 1 },
          updated_by_user_id: ctx.user_id ?? null,
          updated_at: new Date(),
        },
      });
      const before = await tx.exogenous_config_rules.findMany({
        where: { config_id, concept_code },
        orderBy: { sort_order: 'asc' },
      });
      await tx.exogenous_config_rules.deleteMany({
        where: { config_id, concept_code },
      });
      if (rules.length > 0) {
        await tx.exogenous_config_rules.createMany({
          data: rules.map((rule, index) => ({
            config_id,
            concept_code,
            sort_order: index,
            ...rule,
          })),
        });
      }
      await tx.exogenous_config_audit.create({
        data: {
          config_id,
          organization_id: ctx.organization_id,
          accounting_entity_id: ctx.accounting_entity_id,
          config_version: updated.version,
          action,
          concept_code,
          before: { rules: before.map((r: ExogenousRuleSnapshot) => this.snapshot(r)) },
          after: { rules },
          user_id: ctx.user_id ?? null,
        },
      });
      return updated;
    });
  }

  /**
   * Reemplaza todas las reglas de la configuración (la fila ya está
   * bloqueada por quien llama). Devuelve las reglas de antes.
   */
  private async replaceAllRules(
    tx: any,
    config_id: number,
    rules: StoredRule[],
  ): Promise<Array<ExogenousRuleSnapshot & { concept_code: string }>> {
    const before = (await tx.exogenous_config_rules.findMany({
      where: { config_id },
      orderBy: [{ concept_code: 'asc' }, { sort_order: 'asc' }],
    })) as StoredRule[];
    await tx.exogenous_config_rules.deleteMany({ where: { config_id } });
    if (rules.length > 0) {
      await tx.exogenous_config_rules.createMany({
        data: rules.map((rule) => ({ config_id, ...rule })),
      });
    }
    return before.map((r) => ({ concept_code: r.concept_code, ...this.snapshot(r) }));
  }

  private latestTemplate(fiscal_year: number, format_code: string) {
    return this.prisma.exogenous_format_templates.findFirst({
      where: { fiscal_year, format_code, is_system: true },
      include: { concepts: { orderBy: { sort_order: 'asc' } } },
      orderBy: { version: 'desc' },
    }) as unknown as Promise<FormatTemplate | null>;
  }

  private templateInfo(template: FormatTemplate) {
    return {
      version: template.version,
      format_version: template.format_version,
      dian_resolution: template.dian_resolution,
    };
  }

  /** Reglas sugeridas de todos los conceptos del formato, en su orden. */
  private templateFormatRules(template: FormatTemplate): StoredRule[] {
    return template.concepts.flatMap((concept) =>
      this.templateRules(concept).map((rule, index) => ({
        concept_code: concept.concept_code,
        sort_order: index,
        ...rule,
      })),
    );
  }

  /**
   * FF3: lleva las reglas del año de origen a la plantilla del año destino.
   * Un concepto que existía en la plantilla de origen conserva sus reglas
   * (aunque estén vacías); uno nuevo toma las sugeridas. Lo que el destino no
   * admite se omite con su razón.
   */
  private mapRulesToTemplate(
    target: FormatTemplate,
    source_template: FormatTemplate | null,
    source_rules: StoredRule[],
    target_year: number,
  ): { rules: StoredRule[]; skipped: ExogenousCopySkippedRule[] } {
    const columns = new Set(
      (Array.isArray(target.columns) ? (target.columns as TemplateColumn[]) : []).map(
        (c) => c.code,
      ),
    );
    const source_concepts = new Set(
      (source_template?.concepts ?? []).map((c) => c.concept_code),
    );
    for (const rule of source_rules) source_concepts.add(rule.concept_code);
    const target_concepts = new Set(target.concepts.map((c) => c.concept_code));

    const skipped: ExogenousCopySkippedRule[] = [];
    const skip = (rule: StoredRule, reason: string) =>
      skipped.push({
        format_code: target.format_code,
        concept_code: rule.concept_code,
        column_code: rule.column_code,
        reason,
      });

    const rules: StoredRule[] = [];
    for (const concept of target.concepts) {
      if (!source_concepts.has(concept.concept_code)) {
        this.templateRules(concept).forEach((rule, index) =>
          rules.push({ concept_code: concept.concept_code, sort_order: index, ...rule }),
        );
        continue;
      }
      const allowed = [concept.default_source, concept.alternative_source].filter(
        (s): s is ExogenousDataSource => !!s,
      );
      let order = 0;
      for (const rule of source_rules.filter((r) => r.concept_code === concept.concept_code)) {
        if (!columns.has(rule.column_code)) {
          skip(rule, `La columna «${rule.column_code}» no existe en el formato ${target.format_code} de ${target_year}.`);
          continue;
        }
        if (!allowed.includes(rule.source)) {
          skip(rule, `En ${target_year} el concepto no admite la fuente «${SOURCE_LABEL[rule.source] ?? rule.source}».`);
          continue;
        }
        rules.push({ concept_code: concept.concept_code, sort_order: order++, ...this.snapshot(rule) });
      }
    }
    for (const rule of source_rules) {
      if (!target_concepts.has(rule.concept_code)) {
        skip(rule, `El concepto ${rule.concept_code} no existe en la plantilla de ${target_year}.`);
      }
    }
    return { rules, skipped };
  }

  private async findConfigOrThrow(
    ctx: ExogenousConfigContext,
    fiscal_year: number,
    format_code: string,
  ) {
    const config = await this.prisma.exogenous_configs.findFirst({
      where: {
        organization_id: ctx.organization_id,
        accounting_entity_id: ctx.accounting_entity_id,
        fiscal_year,
        format_code,
      },
      include: {
        template: {
          include: { concepts: { orderBy: { sort_order: 'asc' } } },
        },
      },
    });
    if (!config) {
      throw new VendixHttpException(ErrorCodes.EXOGENOUS_CONFIG_NOT_FOUND);
    }
    return config;
  }

  /** Reglas sugeridas por la plantilla, con la fuente por defecto del concepto. */
  private templateRules(concept: ConceptTemplate): ExogenousRuleSnapshot[] {
    const raw = Array.isArray(concept.default_rules)
      ? (concept.default_rules as Array<Partial<ExogenousRuleSnapshot>>)
      : [];
    return raw.map((rule) =>
      this.snapshot({
        column_code: rule.column_code ?? '',
        source: concept.default_source,
        account_pattern: rule.account_pattern ?? null,
        match_type: rule.match_type ?? 'PREFIX',
        exclude: rule.exclude ?? false,
        movement: rule.movement ?? null,
        source_field: null,
      }),
    );
  }

  /**
   * RF1.1/RF1.2: la columna existe en el formato; la fuente es la del concepto
   * o su alternativa declarada; contabilidad exige cuenta y movimiento; otra
   * fuente exige su campo.
   */
  private normalizeRules(
    template: FormatTemplate,
    concept: ConceptTemplate,
    rules: ExogenousRuleDto[],
  ): ExogenousRuleSnapshot[] {
    const columns = new Set(
      (Array.isArray(template.columns)
        ? (template.columns as TemplateColumn[])
        : []
      ).map((c) => c.code),
    );
    const allowed = [concept.default_source, concept.alternative_source].filter(
      (s): s is ExogenousDataSource => !!s,
    );

    return rules.map((rule, index) => {
      const position = `Regla ${index + 1} del concepto ${concept.concept_code}`;
      const invalid = (message: string) =>
        new VendixHttpException(
          ErrorCodes.EXOGENOUS_RULE_INVALID,
          `${position}: ${message}`,
        );

      if (!columns.has(rule.column_code)) {
        throw invalid(
          `la columna «${rule.column_code}» no existe en el formato ${template.format_code}.`,
        );
      }
      const source = rule.source ?? concept.default_source;
      if (!allowed.includes(source)) {
        throw invalid(
          `el concepto no admite la fuente «${SOURCE_LABEL[source]}».`,
        );
      }

      if (source === 'ACCOUNTING') {
        if (!rule.account_pattern) {
          throw invalid('indica la cuenta contable.');
        }
        if (!rule.movement) {
          throw invalid('indica el tipo de movimiento.');
        }
        return {
          column_code: rule.column_code,
          source,
          account_pattern: rule.account_pattern,
          match_type: rule.match_type ?? 'PREFIX',
          exclude: rule.exclude ?? false,
          movement: rule.movement,
          source_field: null,
        };
      }

      if (!rule.source_field) {
        throw invalid(
          `indica el dato que se toma de «${SOURCE_LABEL[source]}».`,
        );
      }
      return {
        column_code: rule.column_code,
        source,
        account_pattern: null,
        match_type: 'PREFIX',
        exclude: false,
        movement: null,
        source_field: rule.source_field,
      };
    });
  }

  private snapshot(rule: ExogenousRuleSnapshot): ExogenousRuleSnapshot {
    return {
      column_code: rule.column_code,
      source: rule.source,
      account_pattern: rule.account_pattern,
      match_type: rule.match_type,
      exclude: rule.exclude,
      movement: rule.movement,
      source_field: rule.source_field,
    };
  }
}
