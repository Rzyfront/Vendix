/** One module, submodule or section inside a submodule, as the cards paint it. */
export interface PanelCard {
  /** Unique among its siblings. */
  key: string;
  label: string;
  icon?: string;
  description?: string;
  /** It shows in the menu. */
  on: boolean;
  /** `false` = nothing to switch here; `note` says why. */
  hasSwitch: boolean;
  /** The switch is there but cannot be changed. */
  locked: boolean;
  /** Short text next to the switch: «Industria», «Va con «Agenda»». */
  note?: string;
  isNew?: boolean;
  /** Submodules of a module, or sections of a submodule. */
  children: readonly PanelCard[];
}

/** From the module down to the entry: `['finance', 'payroll', 'payroll_runs']`. */
export type PanelCardPath = readonly string[];

export interface PanelCardToggle {
  path: PanelCardPath;
  on: boolean;
}

/** `module` is `null` when a module moved, or the module whose submodule did. */
export interface PanelCardMove {
  module: string | null;
  key: string;
  /** New position among the entries on screen. */
  index: number;
}

export interface PanelCardMatch {
  /** Only with the submodules that matched. */
  card: PanelCard;
  /** The module with everything it has: what the pill counts. */
  whole: PanelCard;
  /** Something inside matched: the card opens by itself. */
  open: boolean;
}

/** Without accents or capitals: «cotizacion» finds «Cotizaciones». */
const fold = (text: string): string =>
  text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();

/** Modules that match, each with only the submodules that do. */
export function searchPanelCards(cards: readonly PanelCard[], query: string): PanelCardMatch[] {
  const term = fold(query);
  if (!term) return cards.map((card) => ({ card, whole: card, open: false }));

  const inLabel = (card: PanelCard) => fold(card.label).includes(term);
  const matches = (card: PanelCard) =>
    inLabel(card) || fold(card.description ?? '').includes(term);

  return cards.flatMap((card): PanelCardMatch[] => {
    const inside = card.children.filter((child) => matches(child) || child.children.some(matches));
    if (inside.length) {
      return [{ card: inLabel(card) ? card : { ...card, children: inside }, whole: card, open: true }];
    }
    return matches(card) ? [{ card, whole: card, open: false }] : [];
  });
}

/** «8 de 9»: submodules that show. The ones that do not apply here do not count. */
export function panelCardCount(card: PanelCard): string {
  const countable = card.children.filter((child) => child.on || !child.hasSwitch || !(child.locked && child.note));
  if (!countable.length) return '';
  return `${countable.filter((child) => child.on).length} de ${countable.length}`;
}
