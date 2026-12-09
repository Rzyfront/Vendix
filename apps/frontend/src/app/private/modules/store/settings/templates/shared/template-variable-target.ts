import {
  Directive,
  ElementRef,
  Injectable,
  OnDestroy,
  computed,
  inject,
  signal,
} from '@angular/core';
import type { TemplatesChannel } from '../../../../../../shared/constants/templates-module.constant';
import type { TemplateVariable } from './template-variables.model';

type TextField = HTMLInputElement | HTMLTextAreaElement;

/** Text a variable inserts, with the caret position inside it. */
export interface TemplateVariableInsertion {
  text: string;
  /** Where the caret ends, counted from the start of `text`. */
  caret: number;
}

/**
 * What a variable writes in the template. Every channel writes
 * `{{key}}` without spaces (D12); a print list opens its block with the
 * caret inside, so the next variable picked is a field of its rows.
 */
export function templateVariableInsertion(
  channel: TemplatesChannel,
  variable: TemplateVariable,
): TemplateVariableInsertion {
  if (channel === 'print' && variable.kind === 'list') {
    const open = `{{#each ${variable.key}}}`;
    return { text: `${open}{{/each}}`, caret: open.length };
  }
  const text = `{{${variable.key}}}`;
  return { text, caret: text.length };
}

/**
 * Writes `insertion` over the selection of a text field and tells Angular
 * (an `input` event, the one `ngModel`, reactive forms and `app-input`
 * listen to), so the form value and the dirty state change as if typed.
 */
export function insertIntoTextField(field: TextField, insertion: TemplateVariableInsertion): void {
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? start;
  field.setRangeText(insertion.text, start, end, 'end');
  const caret = start + insertion.caret;
  field.setSelectionRange(caret, caret);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.focus();
}

/**
 * QUI-1199 (S7) · Remembers the text field the person was writing in, so a
 * click on a variable of the panel inserts it at that cursor («clic =
 * insertar en el cursor del campo activo»). The editor page provides one;
 * its fields opt in with `appTemplateVariableTarget`.
 */
@Injectable()
export class TemplateVariableTargetRegistry {
  private readonly active = signal<TextField | TemplateVariableCustomTarget | null>(null);

  /** The editor has a field that can receive a variable. */
  readonly hasTarget = computed(() => this.active() !== null);

  /** A text field, or a custom target such as the email designer canvas. */
  activate(target: TextField | TemplateVariableCustomTarget): void {
    this.active.set(target);
  }

  release(target: TextField | TemplateVariableCustomTarget): void {
    if (this.active() === target) this.active.set(null);
  }

  /**
   * Name of the place the next variable lands in, for the confirmation the
   * person sees when the panel covers the field (phones).
   */
  activeLabel(): string {
    const target = this.active();
    if (!target) return '';
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return 'el diseño';
    const label =
      target.getAttribute('aria-label') ||
      target.labels?.[0]?.textContent?.replace(/\s+/g, ' ').replace(/\*/g, '').trim() ||
      target.getAttribute('placeholder') ||
      '';
    return label ? label : 'el campo activo';
  }

  /** False when no field was focused yet (or it was disabled since). */
  insert(insertion: TemplateVariableInsertion): boolean {
    const target = this.active();
    if (!target) return false;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
      return target.insertVariable(insertion);
    }
    if (target.disabled || target.readOnly || !target.isConnected) return false;
    insertIntoTextField(target, insertion);
    return true;
  }
}

/**
 * A place that is not a text field but takes variables too (the visual
 * email designer writes them where its own cursor is). False = it could not.
 */
export interface TemplateVariableCustomTarget {
  insertVariable(insertion: TemplateVariableInsertion): boolean;
}

/**
 * Marks a text field (or a wrapper like `app-input`/`app-textarea`, whose
 * inner field is used) as a place where the variables panel inserts.
 */
@Directive({
  selector: '[appTemplateVariableTarget]',
  standalone: true,
  host: { '(focusin)': 'onFocus($event)' },
})
export class TemplateVariableTargetDirective implements OnDestroy {
  // Optional: a field shared with screens outside the editors (the print
  // properties panels) is a plain field there.
  private readonly registry = inject(TemplateVariableTargetRegistry, { optional: true });
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private field: TextField | null = null;

  protected onFocus(event: FocusEvent): void {
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      this.field = target;
      this.registry?.activate(target);
    }
  }

  ngOnDestroy(): void {
    const field = this.field ?? this.host.nativeElement.querySelector<TextField>('input, textarea');
    if (field) this.registry?.release(field);
  }
}
