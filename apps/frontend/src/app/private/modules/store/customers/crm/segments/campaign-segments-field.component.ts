import { Component, computed, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MultiSelectorComponent, MultiSelectorOption } from '../../../../../../shared/components';
import { CrmSegment } from '../shared/crm-segments.interface';

/** Most segments one send may combine (`MAX_CAMPAIGN_SEGMENTS` in the API). */
export const MAX_CAMPAIGN_SEGMENTS = 10;

/** Segments of a campaign: several, with search, up to the API maximum (QUI-1482). */
@Component({
  selector: 'app-crm-campaign-segments-field',
  standalone: true,
  imports: [FormsModule, MultiSelectorComponent],
  template: `
    <app-multi-selector
      [label]="label()"
      placeholder="Busca y elige uno o varios segmentos"
      [helpText]="help()"
      [options]="options()"
      [ngModel]="selected()"
      (ngModelChange)="onChange($event)"
    ></app-multi-selector>
  `,
})
export class CampaignSegmentsFieldComponent {
  readonly segments = input<CrmSegment[]>([]);
  /** Segments the campaign has saved, so they keep their name while the list loads. */
  readonly known = input<Array<{ id: number; name: string }>>([]);
  readonly label = input('Segmentos');
  readonly help = input('Un cliente que esté en varios recibe un solo mensaje.');
  readonly selected = model<number[]>([]);

  protected readonly options = computed<MultiSelectorOption[]>(() => {
    const chosen = this.selected();
    const full = chosen.length >= MAX_CAMPAIGN_SEGMENTS;
    const listed = new Set(this.segments().map((segment) => segment.id));
    const rows = [
      ...this.segments().map(({ id, name, last_count }) => ({ id, name, count: last_count })),
      ...this.known()
        .filter((segment) => !listed.has(segment.id))
        .map(({ id, name }) => ({ id, name, count: null })),
    ];
    return rows.map(({ id, name, count }) => ({
      value: id,
      label: name,
      ...(count === null ? {} : { description: `${count} ${count === 1 ? 'cliente' : 'clientes'}` }),
      disabled: full && !chosen.includes(id),
    }));
  });

  protected onChange(values: Array<string | number>): void {
    this.selected.set((values ?? []).map(Number));
  }
}
