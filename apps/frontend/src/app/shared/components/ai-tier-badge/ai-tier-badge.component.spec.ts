import { TestBed } from '@angular/core/testing';
import {
  AiPoolLimitsView,
  AiTierBadgeComponent,
  approxAiMessages,
  approxAiMessagesText,
  formatAiTokens,
} from './ai-tier-badge.component';

/** cuotas-ia-planes T3 — AI level badge (R5, R6, R7, R25, R26, R30). */
describe('AiTierBadgeComponent', () => {
  const pool = (tier: AiPoolLimitsView['tier'], month: number): AiPoolLimitsView => ({
    tier,
    monthly_tokens: month,
    weekly_tokens: Math.floor(month * 0.45),
    window_tokens: Math.floor(month * 0.2),
    approx_monthly_messages: Math.floor(month / 200_000),
  });

  const render = (inputs: Record<string, unknown>) => {
    TestBed.configureTestingModule({ imports: [AiTierBadgeComponent] });
    const fixture = TestBed.createComponent(AiTierBadgeComponent);
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  const emoji = /\p{Extended_Pictographic}/u;

  it('IA Esencial with sparkles and its limits in plain words', () => {
    const el = render({ pool: pool('esencial', 50_000_000), showLimits: true });
    expect(el.querySelector('[data-testid="ai-tier-badge"]')?.textContent?.trim()).toBe(
      'IA Esencial',
    );
    expect(el.querySelector('app-icon')).not.toBeNull();
    const limits = el.textContent ?? '';
    expect(limits).toContain('50 M tokens al mes (~250 mensajes)');
    expect(limits).toContain('22,5 M por semana');
    expect(limits).toContain('10 M cada 5 horas');
    expect(limits.toLowerCase()).not.toContain('ilimitado');
    expect(emoji.test(limits)).toBe(false);
  });

  it('IA x5 Potenciada and IA x10 Turbo', () => {
    expect(render({ pool: pool('potenciada', 250_000_000) }).textContent).toContain(
      'IA x5 Potenciada',
    );
    TestBed.resetTestingModule();
    const turbo = render({ pool: pool('turbo', 500_000_000), showLimits: true });
    expect(turbo.textContent).toContain('IA x10 Turbo');
    expect(turbo.textContent).toContain('~2.500 mensajes');
  });

  it('wraps the develop badge (app-ai-plan-badge): one source for texts and icons (r2 P2-4)', () => {
    const levels = (['esencial', 'potenciada', 'turbo'] as const).map((tier) => {
      TestBed.resetTestingModule();
      const el = render({ tierOnly: tier });
      return el.querySelector('app-ai-plan-badge [data-level]')?.getAttribute('data-level');
    });
    expect(levels).toEqual(['esencial', 'x5', 'x10']);
  });

  it('plan without AI (API plan) renders nothing', () => {
    const el = render({ pool: pool(null, 0) });
    expect(el.querySelector('[data-testid="ai-tier-badge"]')).toBeNull();
  });

  it('explains the single balance; voice only when the plan has it (QUI-1477)', () => {
    const withVoice = render({
      pool: pool('esencial', 50_000_000),
      showLimits: true,
      includesVoice: true,
    });
    expect(withVoice.textContent).toContain('Un solo saldo para texto, imágenes y voz');
    TestBed.resetTestingModule();
    const without = render({ pool: pool('esencial', 50_000_000), showLimits: true });
    expect(without.textContent).toContain('Un solo saldo para texto e imágenes');
  });

  it('says tokens as approximate messages', () => {
    expect(approxAiMessagesText(350_000)).toBe('unos 2 mensajes');
    expect(approxAiMessagesText(320_000)).toBe('1 mensaje y medio');
    expect(approxAiMessagesText(6_400)).toBe('menos de medio mensaje');
  });

  it('formats tokens and approximate messages', () => {
    expect(formatAiTokens(50_000_000)).toBe('50 M');
    expect(formatAiTokens(17_500_000)).toBe('17,5 M');
    expect(formatAiTokens(0)).toBe('0');
    expect(approxAiMessages(50_000_000)).toBe(250);
  });
});
