import { PrismaClient } from '@prisma/client';
import { getPrismaClient } from './shared/client';
import { RETEFUENTE_ACCOUNT_BY_APPLIES_TO } from '../../src/common/services/data/default-account-mappings.data';
import { matchSystemAccount } from '../../src/common/services/data/system-account-meanings.data';

/**
 * Withholding Tax (Retención en la Fuente) Seed
 *
 * Seeds UVT values and default withholding concepts for Colombian tax compliance.
 * Keeps legacy organization defaults with accounting_entity_id=null.
 * Entity-specific records are managed at runtime by fiscal scope services.
 */
export async function seedWithholdingTax(
  prisma?: PrismaClient,
  organization_id: number = 1,
) {
  const client = prisma || getPrismaClient();
  console.log('🌱 Seeding withholding tax data...');

  // ===== UVT Values =====
  // UVT oficial DIAN: 2025 = $49.799 (Resolución DIAN 000193 de dic-2024),
  // 2026 = $52.374 (Resolución DIAN de dic-2025).
  const uvt_values = [
    { year: 2025, value_cop: 49799 },
    { year: 2026, value_cop: 52374 },
  ];

  for (const uvt of uvt_values) {
    const existing = await client.uvt_values.findFirst({
      where: {
        organization_id,
        accounting_entity_id: null,
        year: uvt.year,
      },
      select: { id: true },
    });

    if (existing) {
      await client.uvt_values.update({
        where: { id: existing.id },
        data: { value_cop: uvt.value_cop },
      });
    } else {
      await client.uvt_values.create({
        data: {
          organization_id,
          accounting_entity_id: null,
          year: uvt.year,
          value_cop: uvt.value_cop,
        },
      });
    }
    console.log(`  ✅ UVT ${uvt.year}: $${uvt.value_cop.toLocaleString('es-CO')}`);
  }

  // ===== Withholding Concepts =====
  const concepts: Array<{
    code: string;
    name: string;
    rate: number;
    min_uvt_threshold: number;
    applies_to: 'purchase' | 'service' | 'rent' | 'fees' | 'other';
    supplier_type_filter: 'gran_contribuyente' | 'regimen_simple' | 'persona_natural' | 'any';
    withholding_type?: 'retefuente' | 'reteiva' | 'reteica';
    account_code?: string;
  }> = [
    {
      code: 'RTE_COMPRAS',
      name: 'Retención en Compras',
      rate: 0.025,
      min_uvt_threshold: 27,
      applies_to: 'purchase' as const,
      supplier_type_filter: 'any' as const,
    },
    {
      code: 'RTE_SERV_GEN',
      name: 'Retención en Servicios Generales',
      rate: 0.04,
      min_uvt_threshold: 4,
      applies_to: 'service' as const,
      supplier_type_filter: 'any' as const,
    },
    {
      code: 'RTE_SERV_DEC',
      name: 'Retención en Servicios Declarantes',
      rate: 0.04,
      min_uvt_threshold: 4,
      applies_to: 'service' as const,
      supplier_type_filter: 'any' as const,
    },
    {
      code: 'RTE_HONOR',
      name: 'Retención en Honorarios',
      rate: 0.11,
      min_uvt_threshold: 0,
      applies_to: 'fees' as const,
      supplier_type_filter: 'any' as const,
    },
    {
      code: 'RTE_HONOR_PN',
      name: 'Retención en Honorarios Persona Natural',
      rate: 0.10,
      min_uvt_threshold: 0,
      applies_to: 'fees' as const,
      supplier_type_filter: 'persona_natural' as const,
    },
    {
      code: 'RTE_ARREND',
      name: 'Retención en Arrendamientos',
      rate: 0.035,
      min_uvt_threshold: 27,
      applies_to: 'rent' as const,
      supplier_type_filter: 'any' as const,
    },
    {
      code: 'RTE_OTROS',
      name: 'Retención Otros Conceptos',
      rate: 0.035,
      min_uvt_threshold: 0,
      applies_to: 'other' as const,
      supplier_type_filter: 'any' as const,
    },
    {
      // Concepto laboral: retefuente sobre salarios (art. 383 ET).
      // Base mínima 95 UVT mensuales; la tarifa es progresiva por tabla UVT,
      // pero el motor de nómina actual usa un 1% simplificado para altos
      // ingresos (payroll-calculation.service.ts), así que el concepto refleja
      // esa misma tarifa para mantener coherencia rate*base = retención.
      code: 'RTE_SALARIOS',
      name: 'Salarios y pagos laborales',
      rate: 0.01,
      min_uvt_threshold: 95,
      applies_to: 'other' as const,
      supplier_type_filter: 'any' as const,
      withholding_type: 'retefuente' as const,
      account_code: '236505',
    },
  ];

  for (const concept of concepts) {
    const existing = await client.withholding_concepts.findFirst({
      where: {
        organization_id,
        accounting_entity_id: null,
        code: concept.code,
      },
      select: { id: true, account_code: true },
    });

    // Each retefuente concept credits its own auxiliary of 2365 by
    // `applies_to` (honorarios 236515, servicios 236520, arrendamientos
    // 236530...), never the generic "Compras" one. An explicit account
    // (RTE_SALARIOS -> 236505) wins. A re-run never overwrites an account the
    // merchant already set on an existing concept.
    const default_account_code =
      concept.account_code ??
      ((concept.withholding_type ?? 'retefuente') === 'retefuente'
        ? RETEFUENTE_ACCOUNT_BY_APPLIES_TO[concept.applies_to]
        : undefined);
    // S7 — a system code is only stored when the organization's chart has it
    // with the catalog meaning (an imported 2650 plan names 236520
    // «Comisiones»): otherwise the concept keeps no account of its own and
    // posts through the withholding mapping of its type (resolver).
    // r3 H7: the concept has no accounting entity (organization-wide), so it
    // posts in EVERY chart of the organization: the code must mean the concept
    // in all of them that have it, not just in one.
    const charts_with_code = default_account_code
      ? await client.chart_of_accounts.findMany({
            where: { organization_id, code: default_account_code },
            select: {
              code: true,
              name: true,
              account_type: true,
              nature: true,
              is_active: true,
              accepts_entries: true,
              parent: { select: { name: true } },
            },
          })
      : [];
    const meaning_ok =
      !!default_account_code &&
      charts_with_code.length > 0 &&
      charts_with_code.every((a) =>
        matchSystemAccount(default_account_code, { ...a, parent_name: a.parent?.name }).ok,
      );
    const account_code =
      existing && existing.account_code
        ? undefined
        : meaning_ok
          ? default_account_code
          : undefined;

    const data = {
      name: concept.name,
      rate: concept.rate,
      min_uvt_threshold: concept.min_uvt_threshold,
      applies_to: concept.applies_to,
      supplier_type_filter: concept.supplier_type_filter,
      ...(concept.withholding_type
        ? { withholding_type: concept.withholding_type }
        : {}),
      // r7 H4: an account taken from RETEFUENTE_ACCOUNT_BY_APPLIES_TO is the
      // system's (validated by meaning when posting); an explicit catalog
      // account (RTE_SALARIOS) stays 'user', as the origin backfill does.
      ...(account_code
        ? {
            account_code,
            account_origin: concept.account_code ? 'user' : 'system',
          }
        : {}),
      is_active: true,
    };

    if (existing) {
      await client.withholding_concepts.update({
        where: { id: existing.id },
        data,
      });
    } else {
      await client.withholding_concepts.create({
        data: {
          organization_id,
          accounting_entity_id: null,
          code: concept.code,
          ...data,
        },
      });
    }

    console.log(`  ✅ Concept ${concept.code}: ${concept.name} (${concept.rate * 100}%)`);
  }

  console.log('✅ Withholding tax seed completed');
}
