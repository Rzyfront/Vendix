/**
 * Collapsible side panels of the workflow editor (stages, properties and, in
 * the canvas, the node library): on wide screens (lg+) each one folds to a
 * rail. The choice is a per-viewer convenience kept in localStorage.
 */

import type { WorkflowStageType } from '../../../../../shared/workflows/contract/workflow-contract';

export type EditorPanel = 'stages' | 'properties' | 'library';

export const PANEL_PREFS_KEY = 'vendix_workflow_editor_panels';

export function isWideScreen(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(min-width: 1536px)').matches === true;
}

export function readPanelPref(panel: EditorPanel, fallback: boolean): boolean {
  try {
    const prefs = JSON.parse(localStorage.getItem(PANEL_PREFS_KEY) ?? '{}') as Partial<Record<EditorPanel, boolean>>;
    return typeof prefs[panel] === 'boolean' ? prefs[panel] : fallback;
  } catch {
    return fallback;
  }
}

export function writePanelPref(panel: EditorPanel, collapsed: boolean): void {
  try {
    const prefs = JSON.parse(localStorage.getItem(PANEL_PREFS_KEY) ?? '{}') as Record<string, boolean>;
    localStorage.setItem(PANEL_PREFS_KEY, JSON.stringify({ ...prefs, [panel]: collapsed }));
  } catch {
    // Storage blocked (private mode): the toggle still works for this visit.
  }
}

/**
 * Classes of the properties column. The AI stages (QUI-1557) get a 600 px
 * panel, because their tools need the room; every other stage, and a trigger
 * opened from the canvas, keeps 384 px. Below `xl` the AI panel also stays at
 * 384 px: at 600 px it would leave no room for the route view.
 */
export function propertiesPanelClassFor(panel: {
  vexOpen: boolean;
  collapsed: boolean;
  triggerOpen: boolean;
  stageType: WorkflowStageType | undefined;
}): string {
  if (panel.vexOpen) return 'hidden';
  if (panel.collapsed) return 'lg:hidden';
  const aiStage = !panel.triggerOpen && (panel.stageType === 'ai' || panel.stageType === 'ai_agent');
  return aiStage ? 'lg:w-96 xl:w-panel-wide lg:shrink-0' : 'lg:w-96 lg:shrink-0';
}

/** `.panel-toggle` (fold button) and `.panel-rail` (folded panel) of the editor side panels. */
export const EDITOR_PANEL_STYLES = `
    .panel-toggle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.75rem;
      height: 1.75rem;
      border-radius: var(--radius-md);
      color: var(--color-text-secondary);
      transition: background-color 150ms, color 150ms;
    }
    .panel-toggle:hover {
      color: var(--vx-primary-text, var(--color-primary));
      background: color-mix(in srgb, var(--color-primary) 10%, transparent);
    }
    .panel-rail {
      display: none;
    }
    @media (min-width: 1024px) {
      .panel-rail {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.5rem;
        width: 2.75rem;
        flex-shrink: 0;
        align-self: stretch;
        padding: 0.75rem 0;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-card);
        background: var(--color-surface);
        color: var(--color-text-secondary);
        transition: border-color 150ms, color 150ms;
      }
      .panel-rail:hover {
        color: var(--vx-primary-text, var(--color-primary));
        border-color: color-mix(in srgb, var(--color-primary) 25%, transparent);
      }
    }
    .panel-rail-label {
      writing-mode: vertical-rl;
      transform: rotate(180deg);
      font-size: 0.75rem;
      font-weight: 600;
    }
    .panel-toggle:focus-visible,
    .panel-rail:focus-visible {
      outline: 2px solid var(--color-primary);
      outline-offset: 2px;
    }
`;
