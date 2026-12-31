import { Injectable, computed, signal } from '@angular/core';

/** Cross-channel interruption only; holds no approval, audio, token or transcript. */
@Injectable({ providedIn: 'root' })
export class VexiVoiceSafetyService {
  readonly epoch = signal(0);
  private readonly consents = signal(0);
  /**
   * A spoken approval is in course: its audio is only for that approval, so the
   * live conversation does not listen meanwhile (QUI-1540).
   */
  readonly consentInCourse = computed(() => this.consents() > 0);

  invalidate(): void {
    this.epoch.update((value) => value + 1);
  }

  holdForConsent(): void {
    this.consents.update((value) => value + 1);
  }

  releaseConsent(): void {
    this.consents.update((value) => Math.max(0, value - 1));
  }
}
