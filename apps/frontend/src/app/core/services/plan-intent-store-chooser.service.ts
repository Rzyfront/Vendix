import {
  ApplicationRef,
  EnvironmentInjector,
  Injectable,
  createComponent,
  inject,
} from '@angular/core';

import {
  PlanIntentStoreChooserComponent,
  PlanIntentStoreOption,
} from '../../shared/components/plan-intent-store-chooser/plan-intent-store-chooser.component';

/**
 * Opens the store chooser (S8) and resolves with the chosen store, or `null`
 * when the person dismissed it. Same mounting pattern as SessionLimitPromptService.
 */
@Injectable({ providedIn: 'root' })
export class PlanIntentStoreChooser {
  private readonly injector = inject(EnvironmentInjector);
  private readonly appRef = inject(ApplicationRef);

  choose(stores: PlanIntentStoreOption[]): Promise<PlanIntentStoreOption | null> {
    return new Promise((resolve) => {
      const ref = createComponent(PlanIntentStoreChooserComponent, {
        environmentInjector: this.injector,
      });
      ref.setInput('stores', stores);

      let settled = false;
      const settle = (value: PlanIntentStoreOption | null) => {
        if (settled) return;
        settled = true;
        chosenSub.unsubscribe();
        dismissedSub.unsubscribe();
        resolve(value);
        queueMicrotask(() => {
          this.appRef.detachView(ref.hostView);
          ref.destroy();
        });
      };

      const chosenSub = ref.instance.chosen.subscribe((s) => settle(s));
      const dismissedSub = ref.instance.dismissed.subscribe(() => settle(null));

      this.appRef.attachView(ref.hostView);
      const host = (ref.hostView as unknown as { rootNodes: HTMLElement[] }).rootNodes[0];
      document.body.appendChild(host);
    });
  }
}
