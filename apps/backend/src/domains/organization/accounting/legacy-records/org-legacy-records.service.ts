import { Injectable, Optional } from '@nestjs/common';

import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { BudgetsService } from '../../../store/accounting/budgets/budgets.service';
import { UpdateBudgetDto } from '../../../store/accounting/budgets/dto/update-budget.dto';
import { UpdateBudgetLinesDto } from '../../../store/accounting/budgets/dto/update-budget-lines.dto';
import { QueryBudgetDto } from '../../../store/accounting/budgets/dto/query-budget.dto';
import { FixedAssetsService } from '../../../store/accounting/fixed-assets/fixed-assets.service';
import { UpdateFixedAssetDto } from '../../../store/accounting/fixed-assets/dto/update-fixed-asset.dto';
import { QueryFixedAssetsDto } from '../../../store/accounting/fixed-assets/dto/query-fixed-assets.dto';
import { DisposeAssetDto } from '../../../store/accounting/fixed-assets/dto/dispose-asset.dto';
import { OrgAccountingScopeService } from '../org-accounting-scope.service';

type OwnedRow = { id: number; store_id?: number | null; status?: unknown };

/**
 * F1-Q3 = A (DT-89) · r4 P1-1: los presupuestos y activos fijos sin tienda
 * (`store_id null`) son de la organización. La tienda solo los consulta; aquí
 * el panel de la organización (ORG_ADMIN, sin tienda en contexto) los edita,
 * aprueba, da de baja y enajena con las mismas reglas de negocio del servicio
 * de la tienda. Lo que tiene tienda se edita desde esa tienda.
 *
 * Cada escritura deja una fila en `audit_logs` con el estado anterior y el
 * nuevo.
 */
@Injectable()
export class OrgLegacyRecordsService {
  constructor(
    private readonly scope: OrgAccountingScopeService,
    private readonly fixedAssets: FixedAssetsService,
    private readonly budgets: BudgetsService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  // ── Activos fijos ──────────────────────────────────────────────────────

  findAllFixedAssets(query: QueryFixedAssetsDto) {
    this.scope.requireOrgId();
    return this.fixedAssets.findAll(query);
  }

  findOneFixedAsset(id: number) {
    this.scope.requireOrgId();
    return this.fixedAssets.findOne(id);
  }

  async updateFixedAsset(id: number, dto: UpdateFixedAssetDto) {
    const before = await this.loadOrgFixedAsset(id);
    // r4 P3-2: la organización solo asigna el activo a una tienda suya.
    if (dto.store_id != null) await this.scope.assertStoreInOrg(dto.store_id);
    const after = await this.fixedAssets.update(id, dto);
    await this.record('fixed_asset.org_updated', 'fixed_assets', before, after, {
      changes: dto,
    });
    return after;
  }

  async retireFixedAsset(id: number) {
    const before = await this.loadOrgFixedAsset(id);
    const after = await this.fixedAssets.retire(id);
    await this.record('fixed_asset.org_retired', 'fixed_assets', before, after);
    return after;
  }

  async disposeFixedAsset(id: number, dto: DisposeAssetDto) {
    const before = await this.loadOrgFixedAsset(id);
    const after = await this.fixedAssets.dispose(id, dto);
    await this.record('fixed_asset.org_disposed', 'fixed_assets', before, after, {
      disposal_date: dto.disposal_date,
      disposal_amount: dto.disposal_amount ?? 0,
    });
    return after;
  }

  // ── Presupuestos ───────────────────────────────────────────────────────

  findAllBudgets(query: QueryBudgetDto) {
    this.scope.requireOrgId();
    return this.budgets.findAll(query);
  }

  findOneBudget(id: number) {
    this.scope.requireOrgId();
    return this.budgets.findOne(id);
  }

  updateBudget(id: number, dto: UpdateBudgetDto) {
    return this.budgetAction(id, 'budget.org_updated', () =>
      this.budgets.update(id, dto),
    );
  }

  updateBudgetLines(id: number, dto: UpdateBudgetLinesDto) {
    return this.budgetAction(id, 'budget.org_lines_updated', () =>
      this.budgets.updateLines(id, dto),
    );
  }

  approveBudget(id: number) {
    return this.budgetAction(id, 'budget.org_approved', () =>
      this.budgets.approve(id),
    );
  }

  activateBudget(id: number) {
    return this.budgetAction(id, 'budget.org_activated', () =>
      this.budgets.activate(id),
    );
  }

  closeBudget(id: number) {
    return this.budgetAction(id, 'budget.org_closed', () =>
      this.budgets.close(id),
    );
  }

  removeBudget(id: number) {
    return this.budgetAction(id, 'budget.org_deleted', () =>
      this.budgets.remove(id),
    );
  }

  // ── Internos ───────────────────────────────────────────────────────────

  private async budgetAction<T>(
    id: number,
    action: string,
    run: () => Promise<T>,
  ): Promise<T> {
    this.scope.requireOrgId();
    const before = await this.budgets.findOne(id);
    this.assertOrganizationOwned(
      before,
      'Este presupuesto es de una tienda. Se edita desde esa tienda.',
    );
    const after = await run();
    await this.record(action, 'budgets', before, after);
    return after;
  }

  private async loadOrgFixedAsset(id: number) {
    this.scope.requireOrgId();
    const asset = await this.fixedAssets.findOne(id);
    this.assertOrganizationOwned(
      asset,
      'Este activo fijo es de una tienda. Se edita desde esa tienda.',
    );
    return asset;
  }

  /** Solo lo que no tiene tienda se escribe desde la organización (403). */
  private assertOrganizationOwned(row: OwnedRow, message: string): void {
    if (row.store_id != null) {
      throw new VendixHttpException(ErrorCodes.ORG_RECORD_READ_ONLY, message);
    }
  }

  private async record(
    action: string,
    resource: 'fixed_assets' | 'budgets',
    before: OwnedRow,
    after: unknown,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const context = RequestContextService.getContext();
    const after_status =
      after && typeof after === 'object' && 'status' in after
        ? (after as { status?: unknown }).status
        : null;
    await this.audit?.log({
      userId: context?.user_id ?? undefined,
      organizationId: context?.organization_id ?? undefined,
      action,
      resource,
      resourceId: before.id,
      oldValues: { status: before.status ?? null, store_id: null },
      newValues: { status: after_status ?? before.status ?? null },
      metadata: { panel: 'organization', ...(metadata ?? {}) },
    });
  }
}
