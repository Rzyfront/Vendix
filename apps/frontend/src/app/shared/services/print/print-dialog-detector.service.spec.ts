import { TestBed } from '@angular/core/testing';

import {
  DIALOG_PRINT_MIN_MS,
  DIRECT_PRINT_MAX_MS,
  PRINT_DIALOG_HINT_DISMISSED_KEY,
  PRINT_DIALOG_MODE_KEY,
  PrintDialogDetectorService,
  classifyPrintDuration,
} from './print-dialog-detector.service';

describe('PrintDialogDetectorService', () => {
  const create = (): PrintDialogDetectorService => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [PrintDialogDetectorService] });
    return TestBed.inject(PrintDialogDetectorService);
  };

  beforeEach(() => {
    localStorage.removeItem(PRINT_DIALOG_MODE_KEY);
    localStorage.removeItem(PRINT_DIALOG_HINT_DISMISSED_KEY);
  });

  afterEach(() => {
    localStorage.removeItem(PRINT_DIALOG_MODE_KEY);
    localStorage.removeItem(PRINT_DIALOG_HINT_DISMISSED_KEY);
  });

  it('classifies a print that returned at once as direct, a long block as dialog, and the gap as unknown', () => {
    expect(classifyPrintDuration(150)).toBe('direct');
    expect(classifyPrintDuration(DIRECT_PRINT_MAX_MS - 1)).toBe('direct');
    expect(classifyPrintDuration(DIRECT_PRINT_MAX_MS)).toBeNull();
    expect(classifyPrintDuration(DIALOG_PRINT_MIN_MS - 1)).toBeNull();
    expect(classifyPrintDuration(DIALOG_PRINT_MIN_MS)).toBe('dialog');
    expect(classifyPrintDuration(Number.NaN)).toBeNull();
    expect(classifyPrintDuration(-5)).toBeNull();
  });

  it('starts as unknown on a device that never printed and shows no warning', () => {
    const detector = create();

    expect(detector.mode()).toBe('unknown');
    expect(detector.showDialogWarning()).toBeFalse();
  });

  it('warns after a print that blocked on the dialog and remembers it on this device', () => {
    const detector = create();

    detector.recordPrintDuration(DIALOG_PRINT_MIN_MS + 4_000);

    expect(detector.mode()).toBe('dialog');
    expect(detector.showDialogWarning()).toBeTrue();
    expect(localStorage.getItem(PRINT_DIALOG_MODE_KEY)).toBe('dialog');
    expect(create().mode()).toBe('dialog');
  });

  it('marks direct printing once the device prints without the dialog', () => {
    const detector = create();
    detector.recordPrintDuration(DIALOG_PRINT_MIN_MS + 1);

    detector.recordPrintDuration(300);

    expect(detector.mode()).toBe('direct');
    expect(detector.showDialogWarning()).toBeFalse();
    expect(localStorage.getItem(PRINT_DIALOG_MODE_KEY)).toBe('direct');
  });

  it('keeps the last clear reading when a print falls in the ambiguous gap', () => {
    const detector = create();
    detector.recordPrintDuration(DIALOG_PRINT_MIN_MS + 1);

    detector.recordPrintDuration(DIRECT_PRINT_MAX_MS + 100);

    expect(detector.mode()).toBe('dialog');
  });

  it('hides the warning on this device when dismissed, and brings it back after a direct reading regresses', () => {
    const detector = create();
    detector.recordPrintDuration(DIALOG_PRINT_MIN_MS + 1);

    detector.dismissDialogWarning();

    expect(detector.showDialogWarning()).toBeFalse();
    expect(create().showDialogWarning()).toBeFalse();

    detector.recordPrintDuration(200);
    detector.recordPrintDuration(DIALOG_PRINT_MIN_MS + 1);

    expect(detector.showDialogWarning()).toBeTrue();
  });

  it('ignores a corrupted stored value instead of trusting it', () => {
    localStorage.setItem(PRINT_DIALOG_MODE_KEY, 'whatever');

    expect(create().mode()).toBe('unknown');
  });
});
