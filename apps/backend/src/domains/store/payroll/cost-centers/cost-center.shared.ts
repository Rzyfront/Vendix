import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

/**
 * FV6 fix1 (P-FV6.1 = A): centros de costo de la tienda. Se siembran los tres
 * de siempre; `kind` es el grupo de gasto de la nómina (51/52/72) que usa la
 * causación (`AutoEntryService.resolvePayrollCostCenterLine`).
 */
export const COST_CENTER_KINDS = ['administrative', 'sales', 'operational'] as const;
export type CostCenterKind = (typeof COST_CENTER_KINDS)[number];

export const COST_CENTER_KIND_LABELS: Record<CostCenterKind, string> = {
  administrative: 'Administrativo',
  sales: 'Ventas',
  operational: 'Operativo',
};

/** Grupo PUC de gasto o costo al que va la nómina de cada grupo. */
export const COST_CENTER_KIND_PUC: Record<CostCenterKind, string> = {
  administrative: '51 · Gastos operacionales de administración',
  sales: '52 · Gastos operacionales de ventas',
  operational: '72 · Mano de obra directa (costo de producción)',
};

/** Los tres centros sembrados en cada tienda (misma lista que la migración). */
export const DEFAULT_COST_CENTERS: ReadonlyArray<{
  code: string;
  name: string;
  kind: CostCenterKind;
}> = [
  { code: 'ADM', name: 'Administrativo', kind: 'administrative' },
  { code: 'VEN', name: 'Ventas', kind: 'sales' },
  { code: 'OPE', name: 'Operativo', kind: 'operational' },
];

export function isCostCenterKind(value: unknown): value is CostCenterKind {
  return (COST_CENTER_KINDS as readonly string[]).includes(String(value));
}

/** Código en mayúsculas, sin espacios a los lados. */
export function normalizeCostCenterCode(code: string): string {
  return String(code ?? '').trim().toUpperCase();
}

/** Lo mínimo de Prisma para sembrar y resolver centros (scoped o transacción). */
export interface CostCenterDb {
  cost_centers: {
    findFirst(args: any): Promise<any>;
    createMany(args: any): Promise<any>;
  };
}

/**
 * Siembra perezosa e idempotente de los tres centros de una tienda creada
 * después de la migración. `skipDuplicates` protege de dos llamadas a la vez.
 */
export async function ensureDefaultCostCenters(
  db: CostCenterDb,
  organization_id: number,
  store_id: number,
): Promise<void> {
  // Solo una tienda sin ningún centro: los que ya existen nunca se tocan.
  const existing = await db.cost_centers.findFirst({
    where: { store_id },
    select: { id: true },
  });
  if (existing) return;
  await db.cost_centers.createMany({
    data: DEFAULT_COST_CENTERS.map((c) => ({ organization_id, store_id, ...c })),
    skipDuplicates: true,
  });
}

/**
 * Centro de costo de un empleado al crearlo o editarlo en una tienda:
 *  - con `cost_center_id`: ese centro (de la tienda y activo) y su grupo;
 *  - con solo el grupo (`cost_center`): el centro sembrado de ese grupo;
 *  - sin nada: no cambia (`null`).
 * Devuelve los dos campos que se guardan juntos, para que la causación
 * (que lee `cost_center`) y el reporte (que lee el centro) no diverjan.
 */
export async function resolveEmployeeCostCenter(
  db: CostCenterDb,
  scope: { organization_id: number; store_id?: number | null },
  input: { cost_center_id?: number | null; cost_center?: string | null },
): Promise<{ cost_center_id: number | null; cost_center: CostCenterKind } | null> {
  const store_id = scope.store_id ?? null;
  if (input.cost_center_id != null) {
    const center = await db.cost_centers.findFirst({
      where: { id: Number(input.cost_center_id), ...(store_id != null && { store_id }) },
    });
    if (!center) throw new VendixHttpException(ErrorCodes.PAYROLL_COST_CENTER_FIND_001);
    if (!center.is_active) {
      throw new VendixHttpException(ErrorCodes.PAYROLL_COST_CENTER_INACTIVE_001);
    }
    return { cost_center_id: center.id, cost_center: center.kind };
  }
  if (!isCostCenterKind(input.cost_center)) return null;
  if (store_id == null) return { cost_center_id: null, cost_center: input.cost_center };
  await ensureDefaultCostCenters(db, scope.organization_id, store_id);
  const seeded = DEFAULT_COST_CENTERS.find((c) => c.kind === input.cost_center)!;
  const center = await db.cost_centers.findFirst({
    where: { store_id, code: seeded.code },
  });
  return { cost_center_id: center?.id ?? null, cost_center: input.cost_center };
}
