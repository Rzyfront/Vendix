import { aiPool, aiWindow } from './ai-usage.fixtures';
import { mainAiWindow, orderedAiWindows, renewsLabel } from './ai-usage.util';

describe('QUI-1476 · uso de IA en corto', () => {
  const now = new Date('2026-12-28T13:00:00');

  it('ordena 5 horas, semana y mes', () => {
    const windows = [aiWindow('month', 31), aiWindow('window', 38), aiWindow('week', 42)];
    expect(orderedAiWindows(windows).map((w) => w.key)).toEqual(['window', 'week', 'month']);
    expect(orderedAiWindows(null)).toEqual([]);
  });

  it('la barra única es la de 5 horas, salvo que otra esté más cerca de parar la IA', () => {
    expect(mainAiWindow(null)).toBeNull();
    const calm = aiPool([aiWindow('window', 10), aiWindow('week', 70), aiWindow('month', 79)]);
    expect(mainAiWindow(calm)?.key).toBe('window');
    const week = aiPool([aiWindow('window', 10), aiWindow('week', 88, 'warning'), aiWindow('month', 50)]);
    expect(mainAiWindow(week)?.key).toBe('week');
    const month = aiPool([
      aiWindow('window', 85, 'warning'),
      aiWindow('week', 88, 'warning'),
      aiWindow('month', 100, 'paused'),
    ]);
    expect(mainAiWindow(month)?.key).toBe('month');
  });

  it('dice cuándo se renueva con lo mínimo: hora, día o fecha', () => {
    expect(renewsLabel(aiWindow('window', 1), false, now)).toContain('4:20');
    const friday = aiWindow('week', 1, 'ok', '2027-01-01T09:00:00');
    expect(renewsLabel(friday, false, now)).toBe('vie.');
    expect(renewsLabel(friday, true, now)).toBe('vie. 1 ene.');
    expect(renewsLabel(aiWindow('week', 1), false, now)).toContain('4:20');
    expect(renewsLabel(aiWindow('month', 1, 'ok', '2027-01-16T09:00:00'), false, now)).toBe('16 ene.');
    expect(renewsLabel(aiWindow('window', 0, 'ok', null), false, now)).toBe('');
  });
});
