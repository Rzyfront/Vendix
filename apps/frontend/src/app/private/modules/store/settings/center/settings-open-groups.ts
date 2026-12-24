import { type Signal, computed, inject } from '@angular/core';

import { SettingsCenterService } from './settings-center.service';

/** Ids of the groups the person can open: a page with several shows only those. */
export function openGroupIds(): Signal<ReadonlySet<string>> {
  const center = inject(SettingsCenterService);
  return computed(
    () => new Set(center.sections().flatMap((section) => section.groups).map((group) => group.id)),
  );
}
