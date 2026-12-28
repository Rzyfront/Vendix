import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/** De qué correo se habla. Sin él, el primero de la tienda. */
export class NoticeSourceQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  source_id?: number;
}

export class CreateNoticeSourceDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  /** Correo que ya reenvió avisos sin estar en la lista: se propone al agregarlo. */
  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  email?: string;
}

export class UpdateNoticeSourceDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsInt({ each: true })
  bank_account_ids?: number[];

  /** Tiendas a las que sirve. Con más de una, el correo pasa a ser de la organización. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  store_ids?: number[];

  @IsOptional()
  @IsBoolean()
  paused?: boolean;
}

export class AssignHeldNoticeDto {
  @IsInt()
  @Min(1)
  store_id: number;
}
