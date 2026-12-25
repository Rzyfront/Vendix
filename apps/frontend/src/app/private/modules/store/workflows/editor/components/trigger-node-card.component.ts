import { Component, input } from '@angular/core';
import { IconComponent } from '../../../../../../shared/components/index';

/**
 * Visual card of a trigger node in the canvas: same shape and
 * tokens as `app-stage-node-card`, with the primary tone and a «zap» badge
 * that marks where the flow starts. Purely presentational.
 */
@Component({
  selector: 'app-trigger-node-card',
  standalone: true,
  imports: [IconComponent],
  host: { class: 'block h-full w-full' },
  styles: `
    .node {
      position: relative;
      display: flex;
      height: 100%;
      align-items: center;
      gap: 0.5rem;
      padding: 0 1.5rem 0 0.625rem;
      border: 1px solid color-mix(in srgb, var(--color-primary) 25%, var(--color-border));
      border-radius: var(--radius-xl);
      background: var(--color-surface);
      color: var(--vx-primary-text, var(--color-primary));
      box-shadow: 0 1px 2px color-mix(in srgb, var(--color-text-primary) 6%, transparent);
      transition: border-color 150ms, box-shadow 150ms;
      overflow: hidden;
    }
    .node::before {
      content: '';
      position: absolute;
      inset: 0 auto 0 0;
      width: 3px;
      background: currentColor;
      opacity: 0.85;
    }
    .node:hover {
      border-color: color-mix(in srgb, var(--color-primary) 40%, var(--color-border));
      box-shadow: 0 4px 12px color-mix(in srgb, var(--color-text-primary) 8%, transparent);
    }
    .node.is-selected {
      border-color: var(--color-primary);
      box-shadow:
        0 0 0 4px color-mix(in srgb, var(--color-primary) 15%, transparent),
        0 4px 12px color-mix(in srgb, var(--color-text-primary) 8%, transparent);
    }
    .chip {
      display: flex;
      height: 2rem;
      width: 2rem;
      flex-shrink: 0;
      align-items: center;
      justify-content: center;
      border-radius: var(--radius-lg);
      background: color-mix(in srgb, var(--color-primary) 10%, transparent);
    }
    .name {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      overflow: hidden;
      font-size: 0.8125rem;
      font-weight: 600;
      line-height: 1rem;
      color: var(--color-text-primary);
    }
    .meta {
      display: block;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.6875rem;
      line-height: 1rem;
      color: var(--color-text-secondary);
    }
    .badge {
      position: absolute;
      top: 0.375rem;
      right: 0.375rem;
      display: flex;
      height: 1.125rem;
      width: 1.125rem;
      align-items: center;
      justify-content: center;
      border-radius: var(--radius-pill);
      background: color-mix(in srgb, var(--color-primary) 14%, transparent);
    }
  `,
  template: `
    <div class="node" [class.is-selected]="selected()">
      <span class="chip" aria-hidden="true">
        <app-icon [name]="icon()" [size]="16" />
      </span>
      <span class="min-w-0 flex-1">
        <span class="name" [title]="label()">{{ label() }}</span>
        <span class="meta" [title]="detail()">{{ detail() }}</span>
      </span>
      <span class="badge" title="Disparador: inicia el flujo" aria-hidden="true">
        <app-icon name="zap" [size]="10" />
      </span>
    </div>
  `,
})
export class TriggerNodeCardComponent {
  readonly label = input.required<string>();
  readonly detail = input('');
  readonly icon = input.required<string>();
  readonly selected = input(false);
}
