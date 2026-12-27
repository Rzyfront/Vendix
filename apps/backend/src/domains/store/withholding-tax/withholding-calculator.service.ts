import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  resolveUvt,
  type UvtDbClient,
} from '@common/services/uvt-resolver';
import {
  applyOfficialWithholding,
  civilDateForYear,
} from '@common/services/official-fiscal-resolver';
import { WithholdingCalculationResult } from './interfaces/withholding.interface';
import { deriveCounterpartyType } from './withholding-classification.util';

@Injectable()
export class WithholdingCalculatorService {
  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * UVT (COP) the organization uses in a given year: its own override, the
   * official one, or the previous year's when the year has none (QUI-1207).
   * Shared by the calculator and the resolver so UVT lookup logic lives once.
   * Throws WHT_UVT_NOT_FOUND only when there is no earlier value either.
   */
  async getUvtValue(
    organization_id: number,
    year: number,
    client?: UvtDbClient,
  ): Promise<number> {
    // `client` permite pasar el `tx` de una transacción en curso: sin él la
    // consulta sale por otra conexión del pool mientras la transacción sostiene
    // locks. El `organization_id` explícito mantiene la lectura tenant-safe
    // aunque el `tx` no lleve el scoping de la extensión.
    const uvt = await resolveUvt(client ?? this.prisma, {
      organization_id,
      year,
    });

    if (!uvt) {
      // Never compute a withholding with UVT 0: fail with a clear message and a
      // button to the screen where the UVT of the year is registered.
      throw new VendixHttpException(
        ErrorCodes.WHT_UVT_NOT_FOUND,
        `Aún no está disponible el valor de la UVT ${year} en Vendix. Tus retenciones de este periodo quedan pendientes y se calculan solas cuando se publique.`,
        {
          suggested_action: {
            label: 'Registrar UVT',
            route: '/admin/accounting/taxes/withholding',
          },
        },
      );
    }

    return uvt.value;
  }

  async calculateWithholding(params: {
    amount: number;
    concept_code: string;
    /**
     * Pre-derived counterparty type. Prefer `supplier` for automatic derivation;
     * this param is kept for back-compat with manual callers (controller/service).
     */
    supplier_type?: string;
    /**
     * Optional supplier record. When provided (and `supplier_type` is not),
     * the counterparty type is derived deterministically from the supplier's
     * tax_regime / person_type via `deriveCounterpartyType`.
     */
    supplier?: { tax_regime?: string | null; person_type?: string | null };
    organization_id: number;
    /** Año de la UVT, en la zona horaria de la tienda o el del documento. */
    year: number;
    /** Fecha civil del documento: decide la versión oficial (QUI-1208). */
    on_date?: string;
  }): Promise<WithholdingCalculationResult> {
    const { amount, concept_code, organization_id, year } = params;

    // Derive the counterparty type from the supplier record when no explicit
    // supplier_type was passed, keeping the manual-param path working.
    const supplier_type =
      params.supplier_type ??
      (params.supplier
        ? deriveCounterpartyType(
            params.supplier.tax_regime,
            params.supplier.person_type,
          )
        : undefined);

    // 1. Get the UVT value of the year for the organization
    const uvt_value = await this.getUvtValue(organization_id, year);

    // 2. Find active withholding concept by code for the organization
    const concept = await this.prisma.withholding_concepts.findFirst({
      where: {
        organization_id,
        code: concept_code,
        is_active: true,
      },
    });

    if (!concept) {
      throw new VendixHttpException(ErrorCodes.WHT_CONCEPT_NOT_FOUND);
    }

    const [{ rate, min_uvt_threshold }] = await applyOfficialWithholding(
      this.prisma,
      [concept],
      params.on_date ?? civilDateForYear(year),
    );
    const withholding_type =
      concept.withholding_type as WithholdingCalculationResult['withholding_type'];
    const account_code = concept.account_code ?? null;

    // 3. Calculate threshold in COP
    const threshold_cop = min_uvt_threshold * uvt_value;

    // 4. Check if amount meets the minimum threshold
    if (amount < threshold_cop) {
      return {
        applies: false,
        withholding_amount: 0,
        rate,
        uvt_threshold_cop: threshold_cop,
        concept_code: concept.code,
        concept_name: concept.name,
        withholding_type,
        account_code,
      };
    }

    // 5. Check supplier type filter
    const filter = concept.supplier_type_filter as string;
    if (filter !== 'any' && supplier_type && supplier_type !== filter) {
      return {
        applies: false,
        withholding_amount: 0,
        rate,
        uvt_threshold_cop: threshold_cop,
        concept_code: concept.code,
        concept_name: concept.name,
        withholding_type,
        account_code,
      };
    }

    // 6. Calculate and return the withholding
    const withholding_amount = Math.round(amount * rate * 100) / 100;

    return {
      applies: true,
      withholding_amount,
      rate,
      uvt_threshold_cop: threshold_cop,
      concept_code: concept.code,
      concept_name: concept.name,
      withholding_type,
      account_code,
    };
  }
}
