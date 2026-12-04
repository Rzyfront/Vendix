import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { IconComponent } from '../icon/icon.component';
import { TooltipComponent } from '../tooltip/tooltip.component';

/** Characters of the note shown inside the pill before the ellipsis. */
const PILL_MAX_CHARS = 24;

/**
 * Informal table note (`table_sessions.informal_notes`, QUI-898) as a short
 * pill with the full text in a tooltip. Kitchen views (KDS card and detail,
 * Production, Planta) use it so the note reaches the kitchen without long
 * text. Renders nothing when the note is empty.
 *
 * The pill is a button so a tap on a touch KDS focuses it and opens the
 * tooltip; the click does not bubble, so it never triggers the host card.
 */
@Component({
  selector: 'app-table-note-pill',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, TooltipComponent],
  template: `
    @if (text(); as note) {
      <app-tooltip [content]="'Nota de la mesa: ' + note" position="bottom" color="default" size="lg">
        <button
          type="button"
          class="inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--color-warning,#d97706)] bg-[rgba(217,119,6,0.10)] px-2 py-0.5 text-[11px] font-semibold leading-4 text-[var(--color-text-primary)]"
          [attr.aria-label]="'Nota de la mesa: ' + note"
          data-testid="table-note-pill"
          (click)="$event.stopPropagation()"
          (keydown.enter)="$event.stopPropagation()"
          (keydown.space)="$event.stopPropagation()"
        >
          <app-icon name="notebook-pen" [size]="12" class="shrink-0 text-[var(--color-warning,#d97706)]" />
          <span class="truncate">Mesa: {{ short() }}</span>
        </button>
      </app-tooltip>
    }
  `,
})
export class TableNotePillComponent {
  readonly note = input<string | null | undefined>(null);

  readonly text = computed(() => this.note()?.trim() ?? '');

  readonly short = computed(() => {
    const note = this.text().replace(/\s+/g, ' ');
    return note.length > PILL_MAX_CHARS ? `${note.slice(0, PILL_MAX_CHARS - 1).trimEnd()}…` : note;
  });
}
