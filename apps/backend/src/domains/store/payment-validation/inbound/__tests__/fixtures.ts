import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { simpleParser } from 'mailparser';

/** RECONSTRUCTED bank notices (see `__fixtures__/bank-notices/README.md`). */
export function readFixture(name: string): Buffer {
  return readFileSync(join(__dirname, '..', '..', '__fixtures__', 'bank-notices', name));
}

export async function fixtureText(name: string): Promise<string> {
  const parsed = await simpleParser(readFixture(name));
  return parsed.text ?? '';
}
