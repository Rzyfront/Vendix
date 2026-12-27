import type { ArAgingBucketKey } from '../services/ar-aging.service';

export type AgingBuckets = Record<ArAgingBucketKey, number>;

/** Lo que debe (o se le debe a) una persona, repartido por rango de días. */
export interface AgingBreakdownRow {
  id: number;
  /** `null` si la ficha no tiene nombre: la pantalla decide el texto. */
  name: string | null;
  buckets: AgingBuckets;
  total: number;
  record_count: number;
}

export interface AgingBreakdown {
  /** Número de cuentas en cada rango. */
  bucket_counts: AgingBuckets;
  /** TODOS los clientes o proveedores con saldo, del mayor al menor. */
  breakdown: AgingBreakdownRow[];
}

const emptyBuckets = (): AgingBuckets => ({
  current: 0,
  days_1_30: 0,
  days_31_60: 0,
  days_61_90: 0,
  days_91_120: 0,
  days_120_plus: 0,
});

const round = (value: number) => Math.round(value * 100) / 100;

/** Une reportes (uno por cuenta, o uno por tienda) en uno solo. */
export function mergeAgingBreakdowns(parts: AgingBreakdown[]): AgingBreakdown {
  const bucket_counts = emptyBuckets();
  const rows = new Map<number, AgingBreakdownRow>();

  for (const part of parts) {
    for (const key of Object.keys(bucket_counts) as ArAgingBucketKey[]) {
      bucket_counts[key] += part.bucket_counts[key];
    }
    for (const source of part.breakdown) {
      let row = rows.get(source.id);
      if (!row) {
        row = { id: source.id, name: source.name, buckets: emptyBuckets(), total: 0, record_count: 0 };
        rows.set(source.id, row);
      }
      for (const key of Object.keys(row.buckets) as ArAgingBucketKey[]) {
        row.buckets[key] = round(row.buckets[key] + source.buckets[key]);
      }
      row.total = round(row.total + source.total);
      row.record_count += source.record_count;
    }
  }

  return {
    bucket_counts,
    breakdown: [...rows.values()].sort((a, b) => b.total - a.total),
  };
}

/** Reparte cuentas ya clasificadas por persona y rango. */
export function buildAgingBreakdown(
  accounts: Array<{ id: number; name: string | null; amount: number; bucket: ArAgingBucketKey }>,
): AgingBreakdown {
  return mergeAgingBreakdowns(
    accounts.map(({ id, name, amount, bucket }) => ({
      bucket_counts: { ...emptyBuckets(), [bucket]: 1 },
      breakdown: [
        { id, name, buckets: { ...emptyBuckets(), [bucket]: amount }, total: amount, record_count: 1 },
      ],
    })),
  );
}
