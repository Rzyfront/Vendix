/**
 * QUI-1286 · Test helpers for the close modal of informative banners
 * (`app-banner-dismiss-modal`). Synchronous, so they also work under
 * `jasmine.clock()`.
 */

const text = (node: Element | null | undefined) =>
  node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

/** The open modal body, or null. */
export function bannerModal(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="banner-dismiss-modal"]');
}

/** Radio of a "remind me later" option by its label ("Mañana", "En una semana"…). */
export function bannerModalRadio(label: string): HTMLInputElement | null {
  const labels = Array.from(bannerModal()?.querySelectorAll('label') ?? []);
  return (
    labels.find((l) => text(l) === label)?.querySelector<HTMLInputElement>('input[type="radio"]') ??
    null
  );
}

/** "No volver a mostrar" checkbox, or null when the banner does not allow it. */
export function bannerModalForever(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>('[data-testid="banner-dismiss-forever"]');
}

/** Footer button of the open modal by its text. */
export function bannerModalButton(label: string): HTMLButtonElement | null {
  const wrapper = bannerModal()?.closest('[data-vendix-modal-wrapper]');
  const buttons = Array.from(wrapper?.querySelectorAll<HTMLButtonElement>('button') ?? []);
  return buttons.find((b) => text(b) === label) ?? null;
}

/**
 * Clicks the banner X (`closeSelector`), picks an option or ticks
 * "No volver a mostrar", and confirms. `settle` renders the fixture
 * (each spec passes its own `() => fixture.detectChanges()`).
 */
export function chooseInBannerModal(
  settle: () => void,
  root: HTMLElement,
  choice: { remind?: string; forever?: boolean },
  closeSelector = '.dismissible-banner__close',
): void {
  (root.querySelector(closeSelector) as HTMLButtonElement).click();
  settle();
  if (choice.remind) bannerModalRadio(choice.remind)!.click();
  if (choice.forever) bannerModalForever()!.click();
  settle();
  bannerModalButton(choice.forever ? 'No volver a mostrar' : 'Ocultar aviso')!.click();
  settle();
}
