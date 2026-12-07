import { TestBed } from '@angular/core/testing';

import {
  DIALOG_PRINT_MIN_MS,
  PRINT_DIALOG_HINT_DISMISSED_KEY,
  PRINT_DIALOG_MODE_KEY,
  PrintDialogDetectorService,
} from '../../services/print/print-dialog-detector.service';
import {
  DirectPrintGuideModalComponent,
  KIOSK_PRINTING_FLAG,
  buildMacCommand,
  buildWindowsShortcutTarget,
} from './direct-print-guide-modal.component';
import { DirectPrintNoticeComponent } from './direct-print-notice.component';

describe('Direct print guide (QUI-951)', () => {
  const clearStorage = (): void => {
    localStorage.removeItem(PRINT_DIALOG_MODE_KEY);
    localStorage.removeItem(PRINT_DIALOG_HINT_DISMISSED_KEY);
  };

  beforeEach(clearStorage);
  afterEach(clearStorage);

  it('builds the Windows shortcut target and macOS command with the kiosk flag and the POS URL', () => {
    const url = 'https://mitienda.vendix.com/admin/pos';

    expect(buildWindowsShortcutTarget(url)).toBe(
      `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" ${KIOSK_PRINTING_FLAG} ${url}`,
    );
    expect(buildMacCommand(url)).toBe(`open -na "Google Chrome" --args ${KIOSK_PRINTING_FLAG} ${url}`);
  });

  it('tells in the guide how this device prints', () => {
    TestBed.configureTestingModule({ imports: [DirectPrintGuideModalComponent] });
    const fixture = TestBed.createComponent(DirectPrintGuideModalComponent);
    const detector = TestBed.inject(PrintDialogDetectorService);

    expect(fixture.componentInstance.statusText()).toContain('Aún no sabemos');

    detector.recordPrintDuration(DIALOG_PRINT_MIN_MS + 1);
    expect(fixture.componentInstance.statusText()).toContain('muestra el cuadro');

    detector.recordPrintDuration(100);
    expect(fixture.componentInstance.statusText()).toContain('ya imprime directo');
    expect(fixture.componentInstance.windowsTarget()).toContain(`${KIOSK_PRINTING_FLAG} ${location.origin}/admin/pos`);
  });

  it('shows the POS notice only after the dialog was seen, and hides it when dismissed', () => {
    TestBed.configureTestingModule({ imports: [DirectPrintNoticeComponent] });
    const fixture = TestBed.createComponent(DirectPrintNoticeComponent);
    const host: HTMLElement = fixture.nativeElement;
    const notice = (): Element | null => host.querySelector('[data-testid="direct-print-notice"]');

    fixture.detectChanges();
    expect(notice()).toBeNull();

    TestBed.inject(PrintDialogDetectorService).recordPrintDuration(DIALOG_PRINT_MIN_MS + 1);
    fixture.detectChanges();
    expect(notice()?.textContent).toContain('Esta caja muestra el cuadro de impresión');

    (host.querySelector('[data-testid="direct-print-notice-dismiss"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(notice()).toBeNull();
    expect(localStorage.getItem(PRINT_DIALOG_HINT_DISMISSED_KEY)).toBe('1');
  });
});
