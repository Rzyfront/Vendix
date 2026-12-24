import { parseMoneyCell } from '../../../../../common/money-kernel/parse-money-cell';

const NUMBER_WORDS = new Map<string, number>(Object.entries({
  un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9,
  diez: 10, once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, veinte: 20, veinticinco: 25,
  treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90,
  cien: 100, ciento: 100, doscientos: 200, trescientos: 300, cuatrocientos: 400, quinientos: 500,
  seiscientos: 600, setecientos: 700, ochocientos: 800, novecientos: 900, medio: 0.5,
}));

const MULTIPLIERS = new Map<string, number>(Object.entries({
  mil: 1_000, k: 1_000, luca: 1_000, lucas: 1_000, millon: 1_000_000, millones: 1_000_000,
}));

/**
 * Amounts a text says: «20.000», «50 mil», «50k», «ciento veinte mil», «1 millón
 * 200 mil». It only answers if an amount is written, so when a text can be read
 * in two ways («50 mil, 30 mil») it returns both.
 */
export function amountsIn(text: string): number[] {
  const words =
    text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .match(/\d[\d.,]*\d|\d|[a-z]+/g) ?? [];
  const amounts = new Set<number>();
  /** Thousands and millions already closed, and the number still open. */
  let total = 0;
  let open: number | null = null;
  let openIsWord = false;
  const add = (value: number) => {
    if (value > 0) amounts.add(Math.round(value * 100) / 100);
  };
  const close = () => {
    add(open ?? 0);
    add(total + (open ?? 0));
  };
  for (const word of words) {
    const multiplier = MULTIPLIERS.get(word) ?? null;
    const spoken = NUMBER_WORDS.get(word) ?? null;
    if (/^\d/.test(word)) {
      close();
      open = parseMoneyCell(word);
      openIsWord = false;
    } else if (multiplier !== null) {
      const part: number = (open ?? 1) * multiplier;
      add(part);
      total += part;
      add(total);
      open = null;
    } else if (spoken !== null) {
      if (open !== null && !openIsWord) close();
      open = (openIsWord ? (open ?? 0) : 0) + spoken;
      openIsWord = true;
    } else if (word !== 'y') {
      close();
      total = 0;
      open = null;
      openIsWord = false;
    }
  }
  close();
  return [...amounts];
}
