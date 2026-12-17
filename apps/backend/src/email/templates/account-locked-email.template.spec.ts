import { accountLockedEmail, AccountLockedEmailData } from './account-locked-email.template';

/**
 * QUI-1264 — como persona con la cuenta bloqueada, quiero leer en el correo qué
 * pasó y de dónde vinieron los intentos, y cambiar la contraseña desde ahí.
 */
describe('accountLockedEmail (QUI-1264)', () => {
  const at = new Date('2026-12-17T20:05:00Z');
  const data: AccountLockedEmailData = {
    firstName: 'Ana',
    placeLabel: 'la tienda Café Luna',
    brandName: 'Café Luna',
    branding: { primary_color: '#112233', secondary_color: 'red;}' },
    resetUrl: 'https://luna.test/reset-password?token=abc&store_id=22',
    lockedUntil: new Date('2026-12-17T20:35:00Z'),
    timezone: 'America/Bogota',
    attemptCount: 5,
    attempts: [
      { at, ip: '190.1.2.3', device: 'Chrome en Windows' },
      { at, ip: null, device: null },
    ],
  };

  it.each(['html', 'text'] as const)('%s: motivo, cantidad, hora local, lugar y consejos', (kind) => {
    const body = accountLockedEmail(data)[kind];
    expect(body).toContain('5 intentos con una contraseña incorrecta');
    expect(body).toContain('la tienda Café Luna');
    expect(body).toMatch(/hasta el 17.*3:35/);
    expect(body).toContain('Cambiar contraseña y desbloquear');
    expect(body).toContain('vence en 1 hora');
    expect(body).toContain('190.1.2.3');
    expect(body).toContain('Chrome en Windows');
    expect(body).toContain('Vendix nunca te pide la contraseña por correo ni por teléfono');
    // 2 ubicaciones + IP y dispositivo del segundo intento + los otros 3.
    expect(body.match(/No disponible/g)).toHaveLength(5);
  });

  it.each(['html', 'text'] as const)('%s: explica la ubicación solo si hay alguna', (kind) => {
    const note = 'se calcula a partir de la dirección IP';
    expect(accountLockedEmail(data)[kind]).not.toContain(note);
    const located = [{ at, ip: '190.1.2.3', device: null, location: 'Bogotá' }];
    expect(accountLockedEmail({ ...data, attempts: located })[kind]).toContain(note);
  });

  it('escapa los valores variables y descarta colores y logos inválidos', () => {
    const { html } = accountLockedEmail({
      ...data,
      firstName: '<script>x</script>',
      placeLabel: 'la tienda "><img>',
      branding: { ...data.branding, logo_url: 'javascript:alert(1)' },
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('"><img>');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('red;}');
    expect(html).toContain('background-color:#112233');
    expect(html).toContain('token=abc&amp;store_id=22');
  });

  it('una zona horaria inválida no impide enviar el correo', () => {
    expect(accountLockedEmail({ ...data, timezone: 'Nada/Nada' }).text).toMatch(/3:35/);
  });
});
