import { InjectionToken, Provider, Type } from '@angular/core';
import { WorkflowStageDef } from '../../../../../../../shared/workflows/contract/workflow-contract';
import type { WorkflowEditorStore } from '../../workflow-editor.store';

/**
 * QUI-1225 (D4) · Extension point of the node library. Another feature (for
 * example the WhatsApp agent, QUI-1215) registers its own categories and nodes
 * with `provideWorkflowNodeLibraryExtension(...)`; they show up in the library
 * like the built-in ones (search, favorites, disabled reasons, drag and click).
 *
 * Where to register: in `app.config` or in the `providers` of any route that
 * renders the workflow editor (lazy routes included). The editor page provides
 * `WorkflowNodeLibraryService` itself, so it reads the extensions through the
 * injector of the route it is rendered in.
 */

export interface WorkflowNodeLibraryCategory {
  key: string;
  label: string;
  /** A registered Lucide icon. */
  icon: string;
  /** Position among the categories; built-in ones use 0..40 (default: after them). */
  order?: number;
}

/** What `insert` receives: the editor store and the stage the node goes after (null = loose). */
export interface WorkflowNodeInsertContext {
  store: WorkflowEditorStore;
  afterKey: string | null;
}

export interface WorkflowNodeLibraryNode {
  /** Unique across extensions; also the drag payload (`ext:<id>`). */
  id: string;
  /** A built-in category key (see `WORKFLOW_CAPABILITY_CATEGORIES`) or a registered one. */
  category: string;
  label: string;
  description: string;
  icon: string;
  /** Permission the user needs; without it the node shows disabled. */
  permission?: string;
  /** Plan feature the store needs; without it the node shows locked (opens the paywall). */
  planFeature?: string;
  /**
   * Inserts the node through the store and returns the key of its first stage
   * ('' when nothing was inserted). It should honor `ctx.afterKey` like
   * `store.addStage(type, undefined, { afterKey })` / `store.addCapability`.
   */
  insert(ctx: WorkflowNodeInsertContext): string;
  /**
   * A component rendered in the detail area of every stage for which
   * `matches` is true. It receives the stage key as the input `stageKey`
   * (declare `readonly stageKey = input.required<string>()`).
   */
  panel?: Type<unknown>;
  matches?(stage: WorkflowStageDef): boolean;
}

export interface WorkflowNodeLibraryExtension {
  categories?: readonly WorkflowNodeLibraryCategory[];
  nodes?: readonly WorkflowNodeLibraryNode[];
}

/** Multi-provider token: each feature contributes one extension. */
export const WORKFLOW_NODE_LIBRARY_EXTENSIONS = new InjectionToken<readonly WorkflowNodeLibraryExtension[]>(
  'WORKFLOW_NODE_LIBRARY_EXTENSIONS',
);

/** Provider to register an extension (`providers: [provideWorkflowNodeLibraryExtension({...})]`). */
export function provideWorkflowNodeLibraryExtension(extension: WorkflowNodeLibraryExtension): Provider {
  return { provide: WORKFLOW_NODE_LIBRARY_EXTENSIONS, multi: true, useValue: extension };
}

export interface FlattenedNodeLibraryExtensions {
  categories: WorkflowNodeLibraryCategory[];
  nodes: WorkflowNodeLibraryNode[];
}

/** Every category and node of the extensions; a repeated category key or node id keeps the first one. */
export function flattenNodeLibraryExtensions(
  extensions: readonly WorkflowNodeLibraryExtension[] | null | undefined,
): FlattenedNodeLibraryExtensions {
  const categories = new Map<string, WorkflowNodeLibraryCategory>();
  const nodes = new Map<string, WorkflowNodeLibraryNode>();
  for (const extension of extensions ?? []) {
    for (const category of extension.categories ?? []) {
      if (!categories.has(category.key)) categories.set(category.key, category);
    }
    for (const node of extension.nodes ?? []) {
      if (!nodes.has(node.id)) nodes.set(node.id, node);
    }
  }
  return { categories: [...categories.values()], nodes: [...nodes.values()] };
}

/** Nodes of the extensions that render a panel for `stage`. */
export function extensionPanelsFor(
  extensions: readonly WorkflowNodeLibraryExtension[] | null | undefined,
  stage: WorkflowStageDef,
): { id: string; component: Type<unknown>; inputs: { stageKey: string } }[] {
  return flattenNodeLibraryExtensions(extensions)
    .nodes.filter((n) => n.panel && n.matches?.(stage))
    .map((n) => ({ id: n.id, component: n.panel as Type<unknown>, inputs: { stageKey: stage.key } }));
}
