import { DestroyRef, Injectable, type Signal, computed, inject, signal } from '@angular/core';

/** Unsaved changes of one settings page, as the common save bar needs them. */
export interface SettingsDraft {
  readonly dirty: Signal<boolean>;
  readonly saving: Signal<boolean>;
  /** False while the values cannot be saved (an invalid field). Absent = always valid. */
  readonly valid?: Signal<boolean>;
  /** Resolves `true` only when the server kept the values. */
  save(): Promise<boolean>;
  /** Puts back the last saved values. */
  discard(): void;
}

/**
 * QUI-1228 (S4) · One way to save in every section: a page registers its draft
 * and the shell shows «Guardar cambios / Descartar» and asks before leaving.
 */
@Injectable({ providedIn: 'root' })
export class SettingsDraftService {
  private readonly drafts = signal<readonly SettingsDraft[]>([]);

  readonly dirty = computed(() => this.drafts().some((draft) => draft.dirty()));
  readonly saving = computed(() => this.drafts().some((draft) => draft.saving()));
  /** False while an unsaved page has a value that cannot be saved. */
  readonly valid = computed(() =>
    this.drafts().every((draft) => !draft.dirty() || (draft.valid?.() ?? true)),
  );
  readonly canSave = computed(() => this.dirty() && !this.saving() && this.valid());

  /** Call it in an injection context: the draft leaves with its page. */
  register(draft: SettingsDraft): void {
    this.drafts.update((drafts) => [...drafts, draft]);
    inject(DestroyRef).onDestroy(() =>
      this.drafts.update((drafts) => drafts.filter((other) => other !== draft)),
    );
  }

  /** `false` when a draft could not be saved, also if it throws: its changes stay on screen. */
  async save(): Promise<boolean> {
    if (!this.canSave()) return !this.dirty();
    for (const draft of this.drafts().filter((candidate) => candidate.dirty())) {
      try {
        if (!(await draft.save())) return false;
      } catch (error) {
        console.error('[SettingsDraftService] save failed', error);
        return false;
      }
    }
    return true;
  }

  discard(): void {
    for (const draft of this.drafts()) if (draft.dirty()) draft.discard();
  }
}
