import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { VexFabClearanceService } from '../../../../../../shared/components/vex-floating-avatar/vex-fab-clearance.service';
import { SettingsDraftService } from '../settings-draft.service';
import { SettingsSaveBarComponent } from './settings-save-bar.component';

describe('SettingsSaveBarComponent', () => {
  it('tells the floating Vex when the bar appears and when it leaves', async () => {
    const dirty = signal(false);
    const release = jasmine.createSpy('release');
    const keepClear = jasmine.createSpy('keepClear').and.returnValue(release);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: SettingsDraftService,
          useValue: { dirty, saving: signal(false), canSave: dirty, valid: signal(true) },
        },
        { provide: VexFabClearanceService, useValue: { keepClear } },
      ],
    });
    const fixture = TestBed.createComponent(SettingsSaveBarComponent);
    await fixture.whenStable();
    expect(keepClear).not.toHaveBeenCalled();

    dirty.set(true);
    await fixture.whenStable();
    expect(keepClear).toHaveBeenCalledOnceWith(fixture.nativeElement.querySelector('[role="region"]'));
    expect(release).not.toHaveBeenCalled();

    dirty.set(false);
    await fixture.whenStable();
    expect(release).toHaveBeenCalledTimes(1);
  });
});
