import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import {
  AiPlanBadgeComponent,
  AiPlanBadgeLevel,
  aiPlanBadgeLevel,
} from './ai-plan-badge.component';

describe('AiPlanBadgeComponent', () => {
  let fixture: ComponentFixture<AiPlanBadgeComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AiPlanBadgeComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(AiPlanBadgeComponent);
  });

  async function render(level: AiPlanBadgeLevel | null): Promise<HTMLElement> {
    fixture.componentRef.setInput('nivel', level);
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  const cases: Array<[AiPlanBadgeLevel, string, string]> = [
    ['esencial', 'IA Esencial', 'sparkles'],
    ['x5', 'IA x5 Potenciada', 'zap'],
    ['x10', 'IA x10 Turbo', 'rocket'],
  ];

  for (const [level, text, icon] of cases) {
    it(`shows «${text}» with the system icon «${icon}» for ${level}`, async () => {
      const el = await render(level);
      const pill = el.querySelector('[data-level]');
      expect(pill?.getAttribute('data-level')).toBe(level);
      expect(pill?.textContent?.trim()).toBe(text);
      const iconCmp = fixture.debugElement.query((d) => d.name === 'app-icon');
      expect(iconCmp.componentInstance.name()).toBe(icon);
      expect(iconCmp.nativeElement.getAttribute('aria-hidden')).toBe('true');
    });
  }

  it('renders nothing for null (API plan / no AI)', async () => {
    const el = await render(null);
    expect(el.querySelector('[data-level]')).toBeNull();
    expect(el.textContent?.trim()).toBe('');
  });

  it('never uses emojis nor the word «ilimitado»', async () => {
    for (const [level] of cases) {
      const text = (await render(level)).textContent ?? '';
      expect(/\p{Extended_Pictographic}/u.test(text)).toBeFalse();
      expect(text.toLowerCase()).not.toContain('ilimitado');
    }
  });
});

describe('aiPlanBadgeLevel', () => {
  it('prefers the backend tier (ai_pool.tier)', () => {
    expect(aiPlanBadgeLevel({ code: 'ia-business', ai_pool: { tier: 'esencial' } })).toBe('esencial');
    expect(aiPlanBadgeLevel({ code: 'x', ai_pool: { tier: 'potenciada' } })).toBe('x5');
    expect(aiPlanBadgeLevel({ code: 'x', ai_pool: { tier: 'turbo' } })).toBe('x10');
  });

  it('returns null when the backend says the plan has no AI', () => {
    expect(aiPlanBadgeLevel({ code: 'vendix-impulsa', ai_pool: { tier: null } })).toBeNull();
    expect(aiPlanBadgeLevel({ code: 'vendix-impulsa', ai_pool: null })).toBeNull();
  });

  it('falls back to the plan code when the backend does not expose the tier', () => {
    expect(aiPlanBadgeLevel({ code: 'ia-business' })).toBe('x10');
    expect(aiPlanBadgeLevel({ code: 'ia-business-annual' })).toBe('x10');
    expect(aiPlanBadgeLevel({ code: 'empresarial-pro' })).toBe('x5');
    expect(aiPlanBadgeLevel({ code: 'empresarial-pro-quarterly' })).toBe('x5');
    expect(aiPlanBadgeLevel({ code: 'acceso-exclusivo-annual' })).toBe('x5');
    expect(aiPlanBadgeLevel({ code: 'plan-acceso-especial' })).toBe('x5');
    expect(aiPlanBadgeLevel({ code: 'PLAN-ANUAL-NUEVO' })).toBe('x5');
    expect(aiPlanBadgeLevel({ code: 'vendix-impulsa' })).toBe('esencial');
    expect(aiPlanBadgeLevel({ code: 'emprendedor-pro' })).toBe('esencial');
    expect(aiPlanBadgeLevel({ code: 'trial-default' })).toBe('esencial');
  });

  it('returns null for the API plan and for a missing plan', () => {
    expect(aiPlanBadgeLevel({ code: 'plan-api', is_api_plan: true })).toBeNull();
    expect(aiPlanBadgeLevel(null)).toBeNull();
    expect(aiPlanBadgeLevel(undefined)).toBeNull();
  });
});
