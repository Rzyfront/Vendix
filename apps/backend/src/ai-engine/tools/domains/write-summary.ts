/**
 * La única línea que la persona ve al aplicar o deshacer un paso, y la única
 * que Vex recibe al retomar. Pasada de este largo, el lote la descarta y solo
 * dice «aplicado».
 */
export const WRITE_SUMMARY_MAX = 200;

export interface SummaryPart {
  /** Va siempre: lleva la cuenta aunque no quepan los nombres. */
  head: string;
  labels?: readonly string[];
  /** Nombres con su razón, si caben. */
  detail?: string;
}

function longestThatFits({ head, labels = [], detail }: SummaryPart, room: number) {
  const options = [
    ...(detail ? [`${head}: ${detail}.`] : []),
    ...labels.map((_, cut) => {
      const names = labels.slice(0, labels.length - cut).join(', ');
      return `${head}: ${names}${cut ? ` y ${cut} más` : ''}.`;
    }),
  ];
  return options.find((option) => option.length <= room) ?? `${head}.`;
}

/** Todas las partes caben: se acortan los nombres, nunca la cuenta. */
export function writeSummary(parts: readonly SummaryPart[]): string {
  const bare = (part: SummaryPart) => part.head.length + 1;
  let spare =
    WRITE_SUMMARY_MAX -
    parts.reduce((sum, part) => sum + bare(part), parts.length - 1);
  return parts
    .map((part) => {
      const text = longestThatFits(part, bare(part) + spare);
      spare -= text.length - bare(part);
      return text;
    })
    .join(' ');
}
