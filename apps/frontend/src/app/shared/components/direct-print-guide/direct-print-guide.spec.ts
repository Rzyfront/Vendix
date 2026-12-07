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
import { ToastService } from '../toast/toast.service';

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

  it('keeps a discreet link to the guide unless the device already prints directly', () => {
    TestBed.configureTestingModule({ imports: [DirectPrintNoticeComponent] });
    const fixture = TestBed.createComponent(DirectPrintNoticeComponent);
    const host: HTMLElement = fixture.nativeElement;
    const link = (): HTMLButtonElement | null =>
      host.querySelector('[data-testid="direct-print-guide-link"]');
    const detector = TestBed.inject(PrintDialogDetectorService);

    fixture.detectChanges();
    expect(link()?.textContent).toContain('Imprimir sin el cuadro de impresión');

    detector.recordPrintDuration(DIALOG_PRINT_MIN_MS + 1);
    fixture.detectChanges();
    expect(link()).toBeNull();

    detector.dismissDialogWarning();
    fixture.detectChanges();
    expect(link()).not.toBeNull();

    link()!.click();
    fixture.detectChanges();
    expect(fixture.componentInstance.guideOpen()).toBeTrue();
    fixture.componentInstance.guideOpen.set(false);
    fixture.detectChanges();

    detector.recordPrintDuration(100);
    fixture.detectChanges();
    expect(link()).toBeNull();
  });

  it('warns in the guide that kiosk printing affects everything printed from that Chrome', () => {
    TestBed.configureTestingModule({ imports: [DirectPrintGuideModalComponent] });
    const fixture = TestBed.createComponent(DirectPrintGuideModalComponent);
    fixture.componentInstance.isOpen.set(true);
    fixture.detectChanges();

    const text = (document.body.textContent ?? '') + (fixture.nativeElement.textContent ?? '');
    expect(text).toContain('Afecta todo lo que imprimas desde ese Chrome');
    expect(text).toContain('--user-data-dir');
    expect(text).toContain('--user-data-dir="$HOME/VendixPOS"');
    expect(text).toContain('⌘Q');
  });

  it('tells the cashier when copying fails instead of failing silently', async () => {
    TestBed.configureTestingModule({ imports: [DirectPrintGuideModalComponent] });
    const fixture = TestBed.createComponent(DirectPrintGuideModalComponent);
    const toast = TestBed.inject(ToastService);
    spyOn(toast, 'warning');
    spyOn(navigator.clipboard, 'writeText').and.rejectWith(new Error('denied'));

    fixture.componentInstance.copy('mac', 'open -na');
    await fixture.whenStable();
    await Promise.resolve();

    expect(fixture.componentInstance.copied()).toBeNull();
    expect(toast.warning).toHaveBeenCalledWith('No se pudo copiar. Selecciona el texto y cópialo a mano.');
  });
});
