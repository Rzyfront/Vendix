import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import {
  AiPoolRateView,
  SubscriptionAccessService,
} from '../../../core/services/subscription-access.service';
import { AiImageCostComponent } from './ai-image-cost.component';

describe('AiImageCostComponent (QUI-1477)', () => {
  async function render(rates: AiPoolRateView[]): Promise<string> {
    TestBed.configureTestingModule({
      imports: [AiImageCostComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: SubscriptionAccessService,
          useValue: { getAiPoolRates: () => Promise.resolve(rates) },
        },
      ],
    });
    const fixture = TestBed.createComponent(AiImageCostComponent);
    await fixture.whenStable();
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).textContent?.trim() ?? '';
  }

  it('says what one image takes, in approximate messages', async () => {
    const text = await render([
      { kind: 'image', unit: 'image', tokens: 350_000, approx_messages: 1.8 },
    ]);
    expect(text).toContain('Cada imagen gasta unos 2 mensajes de tu saldo de IA');
  });

  it('shows nothing when the equivalence could not be read', async () => {
    expect(await render([])).toBe('');
  });
});
