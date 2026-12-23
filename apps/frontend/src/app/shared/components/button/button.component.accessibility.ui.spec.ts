import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(join(__dirname, 'button.component.ts'), 'utf8');
const variants = source.match(/const variantClasses = \{([\s\S]*?)\n    \};/)?.[1] ?? '';
const outlineVariant = variants.match(/\boutline:\s*\[([\s\S]*?)\],/)?.[1] ?? '';

describe('ButtonComponent keyboard focus source guards', () => {
  it('preserves the original focus ring for every variant', () => {
    expect(source).toContain("'focus:outline-none'");
    expect(source).toContain("'focus:ring-2'");
    expect(source).toContain("'focus:ring-offset-2'");
  });

  it('preserves existing variants, loading behavior, and click output', () => {
    expect(source).toContain("readonly variant = input<ButtonVariant>('primary');");
    expect(source).toContain('[disabled]="disabled() || loading()"');
    expect(source).toContain('(click)="handleClick($event)"');
    expect(source).toContain('readonly clicked = output<Event>();');
  });

  it('keeps projected action text in the accessible name while visually hiding it during loading', () => {
    expect(source).toContain('<span class="btn-text" [class.sr-only]="loading() && !showTextWhileLoading()">');
    expect(source).toContain('<ng-content></ng-content>');
    expect(source).not.toContain('@if (!loading() || showTextWhileLoading())');
    expect(source).not.toContain('[attr.aria-hidden]');
  });

  it('uses the original primary color for standard outline foreground and preserves its branded border and focus ring', () => {
    // QUI-1340: tono legible de la marca; sin la hoja de volumen, el primario original.
    expect(outlineVariant).toContain("'text-[color:var(--btn-outline-text)]'");
    expect(source).toContain('--btn-outline-text: var(--vx-primary-text, var(--color-primary));');
    expect(outlineVariant).toContain("'btn-outline-border'");
    expect(outlineVariant).toContain("'focus:ring-[var(--color-primary)]/50'");
    expect(outlineVariant).not.toContain("'text-[var(--color-text-primary)]'");

    const secondaryOutline = variants.match(/'outline-secondary':\s*\[([\s\S]*?)\],/)?.[1] ?? '';
    expect(secondaryOutline).toContain("'text-[color:var(--btn-outline-text)]'");
    expect(source).toContain('--btn-outline-text: var(--vx-secondary-text, var(--color-secondary));');
    expect(secondaryOutline).toContain("'btn-outline-secondary-border'");
  });
});
