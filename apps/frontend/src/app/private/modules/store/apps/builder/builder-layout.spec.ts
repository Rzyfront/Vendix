import {
  INITIAL_BUILDER_PANELS,
  contentGridColumns,
  panelsOnDesignChat,
  panelsOnInspectorToggle,
  panelsOnOutlineToggle,
} from './builder-layout';

describe('builder layout (QUI-1091)', () => {
  it('collapses the outline and the inspector separately', () => {
    const outline = panelsOnOutlineToggle(INITIAL_BUILDER_PANELS);
    expect(outline.outlineCollapsed).toBeTrue();
    expect(outline.inspectorCollapsed).toBeFalse();

    const inspector = panelsOnInspectorToggle(INITIAL_BUILDER_PANELS, false);
    expect(inspector.inspectorCollapsed).toBeTrue();
    expect(inspector.outlineCollapsed).toBeFalse();
  });

  it('minimizes the inspector when Vex opens and restores it when Vex closes', () => {
    const withVex = panelsOnDesignChat(INITIAL_BUILDER_PANELS, true);
    expect(withVex.inspectorCollapsed).toBeTrue();

    const closed = panelsOnDesignChat(withVex, false);
    expect(closed.inspectorCollapsed).toBeFalse();
    expect(closed.inspectorBeforeVex).toBeNull();
  });

  it('keeps the inspector open when the user reopens it while Vex assists', () => {
    let state = panelsOnDesignChat(INITIAL_BUILDER_PANELS, true);
    state = panelsOnInspectorToggle(state, true);
    expect(state.inspectorCollapsed).toBeFalse();
    expect(state.inspectorPinned).toBeTrue();

    // Re-sending «open» (e.g. tab change) does not hide it again.
    state = panelsOnDesignChat(state, true);
    expect(state.inspectorCollapsed).toBeFalse();

    state = panelsOnDesignChat(state, false);
    expect(state.inspectorCollapsed).toBeFalse();
    expect(state.inspectorPinned).toBeFalse();
  });

  it('leaves an inspector the user had collapsed before Vex collapsed after Vex closes', () => {
    let state = panelsOnInspectorToggle(INITIAL_BUILDER_PANELS, false);
    state = panelsOnDesignChat(state, true);
    expect(state.inspectorCollapsed).toBeTrue();
    state = panelsOnDesignChat(state, false);
    expect(state.inspectorCollapsed).toBeTrue();
  });

  it('does not reopen an inspector the user minimized by hand while Vex assisted', () => {
    let state = panelsOnDesignChat(INITIAL_BUILDER_PANELS, true);
    state = panelsOnInspectorToggle(state, true); // reopened by hand
    state = panelsOnInspectorToggle(state, true); // minimized by hand
    expect(state.inspectorCollapsed).toBeTrue();
    state = panelsOnDesignChat(state, false);
    expect(state.inspectorCollapsed).toBeTrue();
    expect(state.inspectorPinned).toBeFalse();
  });

  it('gives the preview the space of the collapsed panels', () => {
    expect(contentGridColumns(false, false, false)).toBe('lg:grid-cols-[minmax(0,16rem)_minmax(0,22rem)_minmax(0,1fr)]');
    expect(contentGridColumns(true, false, false)).toBe('lg:grid-cols-[2.75rem_minmax(0,22rem)_minmax(0,1fr)]');
    expect(contentGridColumns(false, true, true)).toBe('lg:grid-cols-[minmax(0,15rem)_2.75rem_minmax(0,1fr)_minmax(0,22rem)]');
    expect(contentGridColumns(true, true, false)).toBe('lg:grid-cols-[2.75rem_2.75rem_minmax(0,1fr)]');
  });
});
