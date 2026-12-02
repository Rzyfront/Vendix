/**
 * Test-only helper (imported by specs, never by app code).
 *
 * Karma runs a desktop-sized window, so `@media (max-width: 640px)` rules do
 * not apply to the test page. To measure the real phone layout, the rendered
 * element (with its emulated-encapsulation attributes) and every stylesheet
 * of the page are copied into an iframe of `width` px, whose own viewport
 * makes the phone rules apply.
 */
export interface PhoneLayoutOptions {
  /** Selector of the banner root inside the copied markup. */
  root: string;
  /** Controls that must stay fully visible at rest (>=40px, not clipped). */
  controls?: string[];
  /** Viewport width of the iframe (default 360). */
  width?: number;
  /** Root font size, e.g. `'20px'` to emulate a large browser font. */
  rootFontSize?: string;
}

export interface PhoneLayoutResult {
  /** `innerWidth` of the iframe: proves the phone viewport applied. */
  viewportWidth: number;
  /** Rendered height of the root (padding and border included). */
  height: number;
  /** Selectors of required controls that are missing, small or clipped. */
  clipped: string[];
}

export async function phoneLayout(
  element: HTMLElement,
  options: PhoneLayoutOptions,
): Promise<PhoneLayoutResult> {
  const width = options.width ?? 360;
  const iframe = document.createElement('iframe');
  iframe.style.cssText = `width:${width}px;height:640px;border:0;position:absolute;left:-9999px`;
  document.body.appendChild(iframe);
  try {
    const doc = iframe.contentDocument as Document;
    const css = Array.from(document.styleSheets)
      .map((sheet) => {
        try {
          return Array.from(sheet.cssRules)
            .map((rule) => rule.cssText)
            .join('\n');
        } catch {
          return '';
        }
      })
      .join('\n');
    const rootFont = options.rootFontSize ? `html{font-size:${options.rootFontSize}}` : '';
    doc.open();
    doc.write(
      `<!doctype html><html><head><style>body{margin:0}${css}${rootFont}</style></head><body>${element.outerHTML}</body></html>`,
    );
    doc.close();
    const root = doc.querySelector(options.root) as HTMLElement | null;
    if (!root) {
      return { viewportWidth: iframe.contentWindow?.innerWidth ?? 0, height: 0, clipped: [options.root] };
    }
    const box = root.getBoundingClientRect();
    const clipped = (options.controls ?? []).filter((selector) => {
      const node = root.querySelector(selector);
      if (!node) return true;
      const rect = node.getBoundingClientRect();
      return (
        rect.height < 40 ||
        rect.width < 40 ||
        rect.top < box.top - 0.5 ||
        rect.bottom > box.bottom + 0.5 ||
        rect.left < box.left - 0.5 ||
        rect.right > box.right + 0.5
      );
    });
    return {
      viewportWidth: iframe.contentWindow?.innerWidth ?? 0,
      height: box.height,
      clipped,
    };
  } finally {
    iframe.remove();
  }
}
