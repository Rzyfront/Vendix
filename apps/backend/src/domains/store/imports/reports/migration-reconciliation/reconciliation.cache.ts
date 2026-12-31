import { createHash } from 'node:crypto';
import { MAX_REPEATED, type RepeatedRecords } from './reconciliation.records';

/** What an open report asks for again: its next page of rows, the PDF, the workbook. */
const KEEP_MS = 5 * 60_000;

interface Entry {
  value: Promise<RepeatedRecords>;
  until: number;
  /** Ids and figures it holds; 0 while it is being worked out. */
  weight: number;
}

/**
 * The repeated records of the last reports, by what their imports kept when
 * they ended: with another import, or another store, it is another key. Two
 * requests at once wait for the same reading. Only ids and figures, and all of
 * them together never more than the ones of one report.
 */
export class RepeatedCache {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly max = MAX_REPEATED) {}

  get(of: string, read: () => Promise<RepeatedRecords>): Promise<RepeatedRecords> {
    const key = createHash('sha256').update(of).digest('hex');
    for (const [old, { until }] of this.entries) if (until <= Date.now()) this.entries.delete(old);
    const known = this.entries.get(key);
    if (known) return known.value;
    const entry: Entry = { value: read(), until: Date.now() + KEEP_MS, weight: 0 };
    this.entries.set(key, entry);
    entry.value.then(
      ({ chains, solved }) => {
        entry.weight = 1 + chains.length + solved.length;
        let total = [...this.entries.values()].reduce((sum, { weight }) => sum + weight, 0);
        // The oldest ones go first, and one that is too large does not stay either.
        for (const [old, { weight }] of this.entries) {
          if (total <= this.max) break;
          if (weight === 0) continue;
          this.entries.delete(old);
          total -= weight;
        }
      },
      () => this.entries.delete(key),
    );
    return entry.value;
  }
}
