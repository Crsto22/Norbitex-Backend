import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

export const GASTO_METODOS_PAGO = [
  'efectivo',
  'transferencia',
  'tarjeta',
  'yape',
  'plin',
  'otro',
] as const;

export type GastoMetodoPagoValue = (typeof GASTO_METODOS_PAGO)[number];

export class CreateExpenseDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  categoriaGastoId: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  monto: number;

  @IsDateString()
  fecha: string;

  @IsOptional()
  @IsIn(GASTO_METODOS_PAGO)
  metodoPago?: GastoMetodoPagoValue;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  descripcion?: string;

  @IsOptional()
  @IsBoolean()
  comprobanteRuc?: boolean;

  @IsOptional()
  @IsBoolean()
  recurrente?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  sucursalId?: number | null;
}
