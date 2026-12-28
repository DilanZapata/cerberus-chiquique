import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsNumber, IsOptional, IsString, IsUUID, MaxLength, Min, ValidateNested } from 'class-validator';

export class ReviewManyItemDto {
  /** La solicitud de hora extra pendiente (la misma que se aprueba una por una). */
  @IsUUID()
  id!: string;

  /** Horas a aprobar de esa solicitud (en pasos de media hora). Sin valor = todo lo pendiente. */
  @IsOptional()
  @IsNumber()
  @Min(0.5)
  approvedHours?: number;
}

/** Aprobar varias solicitudes de hora extra de una vez: la lista que la persona tiene en pantalla. */
export class ReviewManyOvertimeDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => ReviewManyItemDto)
  items!: ReviewManyItemDto[];

  /** Motivo (opcional) que queda en cada autorizacion. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
