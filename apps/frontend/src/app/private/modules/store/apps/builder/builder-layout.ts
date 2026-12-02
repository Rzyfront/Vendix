/**
 * QUI-1091 — layout of the shared app page editor: the sections panel and
 * the inspector collapse on their own (each leaves a slim tab to reopen it)
 * and the preview takes the space they free. While Vex assists, the
 * inspector minimizes by itself unless the user reopens it by hand.
 *
 * Pure: the editor keeps the state in signals and asks these functions.
 */

export interface BuilderPanelsState {
  outlineCollapsed: boolean;
  inspectorCollapsed: boolean;
  /**
   * The user toggled the inspector by hand while Vex was open: Vex no longer
   * moves it, and closing Vex leaves it as the user left it.
   */
  inspectorPinned: boolean;
  /** Inspector state before Vex minimized it, restored when Vex closes. */
  inspectorBeforeVex: boolean | null;
}

export const INITIAL_BUILDER_PANELS: BuilderPanelsState = {
  outlineCollapsed: false,
  inspectorCollapsed: false,
  inspectorPinned: false,
  inspectorBeforeVex: null,
};

/** Vex opens: the inspector minimizes (unless the user pinned it open); Vex closes: it comes back as it was. */
export function panelsOnDesignChat(state: BuilderPanelsState, open: boolean): BuilderPanelsState {
  if (open) {
    if (state.inspectorBeforeVex !== null) return state;
    return {
      ...state,
      inspectorBeforeVex: state.inspectorCollapsed,
      inspectorCollapsed: state.inspectorPinned ? state.inspectorCollapsed : true,
    };
  }
  if (state.inspectorBeforeVex === null) return { ...state, inspectorPinned: false };
  return {
    ...state,
    inspectorCollapsed: state.inspectorPinned ? state.inspectorCollapsed : state.inspectorBeforeVex,
    inspectorPinned: false,
    inspectorBeforeVex: null,
  };
}

/** The user toggles the inspector; while Vex is open the user's choice wins over Vex's. */
export function panelsOnInspectorToggle(state: BuilderPanelsState, vexOpen: boolean): BuilderPanelsState {
  const collapsed = !state.inspectorCollapsed;
  return {
    ...state,
    inspectorCollapsed: collapsed,
    inspectorPinned: vexOpen ? true : state.inspectorPinned,
  };
}

export function panelsOnOutlineToggle(state: BuilderPanelsState): BuilderPanelsState {
  return { ...state, outlineCollapsed: !state.outlineCollapsed };
}

/**
 * Grid columns of the Contenido tab on laptops and up (outline · inspector ·
 * preview · Vex). Literal class strings so Tailwind keeps them; below `lg`
 * the panels stack in one column.
 */
const CONTENT_COLUMNS: Record<string, string> = {
  // outline, inspector, chat → classes
  'open,open,off': 'lg:grid-cols-[minmax(0,16rem)_minmax(0,22rem)_minmax(0,1fr)]',
  'open,open,on': 'lg:grid-cols-[minmax(0,14rem)_minmax(0,19rem)_minmax(0,1fr)_minmax(0,21rem)]',
  'open,rail,off': 'lg:grid-cols-[minmax(0,16rem)_2.75rem_minmax(0,1fr)]',
  'open,rail,on': 'lg:grid-cols-[minmax(0,15rem)_2.75rem_minmax(0,1fr)_minmax(0,22rem)]',
  'rail,open,off': 'lg:grid-cols-[2.75rem_minmax(0,22rem)_minmax(0,1fr)]',
  'rail,open,on': 'lg:grid-cols-[2.75rem_minmax(0,20rem)_minmax(0,1fr)_minmax(0,22rem)]',
  'rail,rail,off': 'lg:grid-cols-[2.75rem_2.75rem_minmax(0,1fr)]',
  'rail,rail,on': 'lg:grid-cols-[2.75rem_2.75rem_minmax(0,1fr)_minmax(0,22rem)]',
};

export function contentGridColumns(outlineCollapsed: boolean, inspectorCollapsed: boolean, chatVisible: boolean): string {
  const key = `${outlineCollapsed ? 'rail' : 'open'},${inspectorCollapsed ? 'rail' : 'open'},${chatVisible ? 'on' : 'off'}`;
  return CONTENT_COLUMNS[key];
}
