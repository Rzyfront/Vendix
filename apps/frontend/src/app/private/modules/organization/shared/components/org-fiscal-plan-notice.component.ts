import { Component, computed, inject, input } from '@angular/core';

import {
  FISCAL_NOTICE_COPY,
  FiscalModuleNoticeComponent,
  FiscalNoticeFamily,
} from '../../../../../shared/components/fiscal-module-notice/fiscal-module-notice.component';
import { OrgStorePlanService } from '../services/org-store-plan.service';

/**
 * F6-R6 (R5, R9, R11 · DT-73, DT-72): plan notice of an organization fiscal
 * shell, evaluated with the plan of the store chosen in the establishment
 * selector. `storeId` null = «Todos (consolidado)»: one notice naming the
 * stores whose plan lacks the switch, none when every store has it (F6-P1 A).
 * The upgrade link opens that store's subscription in the organization panel.
 */
@Component({
  selector: 'app-org-fiscal-plan-notice',
  standalone: true,
  imports: [FiscalModuleNoticeComponent],
  template: `
    <app-fiscal-module-notice
      kind="plan"
      [family]="family()"
      [enabled]="enabled()"
      [stores]="storeNames()"
      [consolidated]="storeId() === null"
      [upgradeRoute]="upgradeRoute()"
      [includesDianEvents]="includesDianEvents()"
    />
  `,
})
export class OrgFiscalPlanNoticeComponent {
  private readonly plans = inject(OrgStorePlanService);

  readonly family = input.required<FiscalNoticeFamily>();
  /** Store chosen in the establishment selector; `null` = all stores. */
  readonly storeId = input<number | null>(null);
  readonly includesDianEvents = input(false);

  private readonly switchKey = computed(() => FISCAL_NOTICE_COPY[this.family()].switchKey);

  private readonly storesWithoutSwitch = computed(() =>
    this.plans.stores().filter((store) => store.switches?.[this.switchKey()] === false),
  );

  readonly enabled = computed<boolean | null>(() => {
    const id = this.storeId();
    if (id !== null) return this.plans.switchFor(id, this.switchKey());
    return this.storesWithoutSwitch().length ? false : null;
  });

  readonly storeNames = computed<readonly string[]>(() => {
    const id = this.storeId();
    if (id === null) return this.storesWithoutSwitch().map((store) => store.store_name);
    const store = this.plans.stores().find((item) => item.store_id === id);
    return store ? [store.store_name] : [];
  });

  readonly upgradeRoute = computed(() => {
    const id = this.storeId();
    return id !== null ? `/admin/subscriptions/stores/${id}` : '/admin/subscriptions';
  });

  constructor() {
    this.plans.ensureLoaded();
  }
}
