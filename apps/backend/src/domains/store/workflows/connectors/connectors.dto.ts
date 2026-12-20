import { IsIn, IsInt, IsOptional, IsString, MaxLength, Matches, Max, Min } from 'class-validator';

/** Body of `POST /store/workflows/connectors/whatsapp/test`. */
/** Fields are required only for WhatsApp; the service enforces it (email and DIAN send no body). */
export class TestWhatsappConnectorDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  to?: string;

  @IsOptional()
  @IsString()
  @MaxLength(600)
  template?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(/^[a-z]{2,3}(_[A-Za-z]{2,4})?$/, { message: 'language must be like es or es_CO' })
  language?: string;

  /** Positional variables separated by `|`, as in the action. */
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  params?: string;

  // ---- QUI-1225 (F6): external connectors («Probar» sends nothing real) ----

  /** Name of the API key to test; empty = the store's only one for the service. */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Z][A-Z0-9_]{0,59}$/, { message: 'credential must be a stored credential name' })
  credential?: string;

  /** Resend / SendGrid. */
  @IsOptional()
  @IsIn(['resend', 'sendgrid'])
  provider?: 'resend' | 'sendgrid';

  /** SMTP user. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  smtp_user?: string;

  /** SMTP port (465, 587, 25 or 2525). */
  @IsOptional()
  @IsInt()
  @Min(25)
  @Max(2525)
  smtp_port?: number;

  /** QUI-1225 (F6, batch 2): Envía environment of the test. */
  @IsOptional()
  @IsIn(['production', 'sandbox'])
  environment?: 'production' | 'sandbox';
}
