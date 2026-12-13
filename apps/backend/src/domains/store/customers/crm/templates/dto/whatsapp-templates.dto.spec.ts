import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SaveWhatsappTemplateDto } from './whatsapp-templates.dto';

async function messagesOf(body: Record<string, unknown>): Promise<string[]> {
  const errors = await validate(plainToInstance(SaveWhatsappTemplateDto, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return errors.flatMap((error) => Object.values(error.constraints ?? {}));
}

const bindings = (n: number) => Array.from({ length: n }, () => 'customer.first_name');

// QUI-1199 · E-W4: with more body variables than Meta admits the request was
// refused with «Una variable solo puede ser un dato del negocio…».
describe('SaveWhatsappTemplateDto · variables del cuerpo (E-W4)', () => {
  it('acepta hasta 10 variables, en la forma de objeto y en la vieja de lista', async () => {
    await expect(messagesOf({ design: {}, variable_bindings: { body: bindings(10) } })).resolves.toEqual([]);
    await expect(messagesOf({ design: {}, variable_bindings: bindings(10) })).resolves.toEqual([]);
  });

  it('con 11 dice cuántas admite y cuántas tiene', async () => {
    await expect(messagesOf({ design: {}, variable_bindings: { body: bindings(11) } })).resolves.toEqual([
      'El cuerpo admite hasta 10 variables; tiene 11.',
    ]);
    await expect(messagesOf({ design: {}, variable_bindings: bindings(11) })).resolves.toEqual([
      'El cuerpo admite hasta 10 variables; tiene 11.',
    ]);
  });

  it('un dato que no es texto corto sigue con el mensaje de siempre', async () => {
    await expect(messagesOf({ design: {}, variable_bindings: { body: [42] } })).resolves.toEqual([
      'Una variable solo puede ser un dato del negocio o texto fijo.',
    ]);
  });
});
