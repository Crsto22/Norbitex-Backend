import { IsIn } from 'class-validator';

export class UpdateExpenseStatusDto {
  @IsIn(['pendiente', 'aprobado', 'rechazado'])
  estado: 'pendiente' | 'aprobado' | 'rechazado';
}
