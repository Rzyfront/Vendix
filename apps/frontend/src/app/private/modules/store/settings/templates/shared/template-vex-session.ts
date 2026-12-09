import { computed, signal } from '@angular/core';
import {
  cloneDesignDocument,
  type VexDesignDocument,
} from '../../../apps/services/vex-design-chat.service';
import type {
  VexDesignApplyEvent,
  VexDesignDiscardEvent,
  VexDesignPreviewEvent,
} from '../../../apps/page-builder/vex-design-chat-panel.component';

/**
 * Why the session puts a document in the editor: show a proposal, put back
 * the document from before it, keep an applied one, or revert an applied
 * change («Descartar» on it, «Descartar todo»).
 */
export type TemplateVexLoadReason = 'preview' | 'restore' | 'apply' | 'revert';

/** How the session reads and writes the document an editor shows. */
export interface TemplateVexEditorBinding<T extends VexDesignDocument> {
  /** The editor's current document (signal-backed), or null while it loads. */
  read: () => T | null;
  /** Puts a document in the editor (and therefore in its preview). */
  load: (document: T, reason: TemplateVexLoadReason) => void;
  /** Whether the editor has unsaved changes (read when a proposal arrives). */
  isDirty?: () => boolean;
}

/** Added to the «Aplicar» hint when the proposal sits on unsaved manual changes. */
export const VEX_APPLY_INCLUDES_UNSAVED = 'Incluye tus cambios sin guardar.';

/**
 * QUI-1199 (S9, D14) · «Diseñar con Vex» state an editor shares with the
 * chat panel, the same for print, email and WhatsApp:
 *
 * - a pending proposal is shown first in the editor's own preview; the
 *   document from before it is kept aside and the panel keeps working on it
 *   (`draft`), so the proposal stays applicable;
 * - «Aplicar» keeps what the editor shows; «Descartar» puts the previous
 *   document back; reverting an applied change loads what the panel sends;
 * - `mounted` keeps the panel (and its conversation) alive once opened, even
 *   while it is hidden behind the Vista previa tab on a phone.
 */
export class TemplateVexSession<T extends VexDesignDocument> {
  private readonly before = signal<T | null>(null);
  /** The editor had unsaved changes when the proposal arrived: Aplicar saves them too. */
  private readonly unsavedBefore = signal(false);

  /** Summary of the proposal on screen, or null. */
  readonly proposal = signal<string | null>(null);
  readonly mounted = signal(false);

  /** What the panel works on: the document before the proposal on screen. */
  readonly draft = computed<T | null>(() => this.before() ?? this.editor.read());

  /** The editor is showing a proposal the person has not decided on yet. */
  readonly previewing = computed(() => this.before() !== null);

  constructor(private readonly editor: TemplateVexEditorBinding<T>) {}

  /**
   * The «Aplicar» hint of the editor, saying when it also saves the manual
   * changes made before the proposal (they are labeled as the Vex version).
   */
  applyHint(base: string): string {
    return this.unsavedBefore() ? `${base} ${VEX_APPLY_INCLUDES_UNSAVED}`.trim() : base;
  }

  mount(): void {
    this.mounted.set(true);
  }

  /**
   * Another template opens in the same editor: a proposal on screen
   * belonged to the previous one, so it is dropped without loading anything
   * back into the editor (the new template loads its own document).
   */
  reset(): void {
    this.before.set(null);
    this.unsavedBefore.set(false);
    this.proposal.set(null);
  }

  /** Panel `previewDraft`: show the pending proposal, or put back what was there. */
  preview(event: VexDesignPreviewEvent<T> | null): void {
    if (event) {
      const current = this.editor.read();
      if (!current) return;
      if (!this.before()) {
        this.unsavedBefore.set(this.editor.isDirty?.() ?? false);
        this.before.set(cloneDesignDocument(current));
      }
      this.proposal.set(event.summary);
      this.editor.load(cloneDesignDocument(event.document), 'preview');
      return;
    }
    this.proposal.set(null);
    this.unsavedBefore.set(false);
    const before = this.before();
    if (!before) return;
    this.before.set(null);
    this.editor.load(before, 'restore');
  }

  /**
   * Panel `applyDraft`: the editor already shows the proposal (with any touch
   * the person made while looking at it), so it stays; otherwise it loads.
   */
  apply(event: VexDesignApplyEvent<T>): void {
    const shown = this.previewing();
    this.before.set(null);
    this.unsavedBefore.set(false);
    this.proposal.set(null);
    if (!shown) this.editor.load(cloneDesignDocument(event.document), 'apply');
  }

  /** Panel `discardDraft`: an applied change reverted, or «Descartar todo». */
  discard(event: VexDesignDiscardEvent<T>): void {
    this.before.set(null);
    this.unsavedBefore.set(false);
    this.proposal.set(null);
    this.editor.load(cloneDesignDocument(event.document), 'revert');
  }
}

/** What an editor's Guardar offers to the save of an applied Vex proposal. */
export interface TemplateVexSaveGate {
  /** Resolves once the variable check of the current texts finished. */
  settled: () => Promise<unknown>;
  canSave: () => boolean;
  blockedReason: () => string;
  /** Saves the template as a Vex version. */
  save: () => Promise<unknown>;
  warn: (message: string) => void;
}

/**
 * «Aplicar» saves the proposal as a Vex version through the same path as
 * Guardar (D14, D109): it waits for the variable check of the new texts and,
 * when Guardar would refuse, keeps the proposal in the editor and says why.
 * Returns whether it saved.
 */
export async function saveAppliedVexProposal(gate: TemplateVexSaveGate): Promise<boolean> {
  await gate.settled();
  if (!gate.canSave()) {
    gate.warn(`Propuesta aplicada, pero aún no se puede guardar: ${gate.blockedReason()}`);
    return false;
  }
  await gate.save();
  return true;
}
