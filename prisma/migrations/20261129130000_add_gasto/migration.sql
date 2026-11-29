-- CreateEnum
CREATE TYPE "GastoMetodoPago" AS ENUM ('efectivo', 'transferencia', 'tarjeta', 'yape', 'plin', 'otro');

-- CreateEnum
CREATE TYPE "GastoEstado" AS ENUM ('pendiente', 'aprobado', 'rechazado');

-- CreateTable
CREATE TABLE "gasto" (
    "id" BIGSERIAL NOT NULL,
    "empresa_id" BIGINT NOT NULL,
    "sucursal_id" BIGINT,
    "categoria_gasto_id" BIGINT NOT NULL,
    "monto" DECIMAL(12,2) NOT NULL,
    "fecha" DATE NOT NULL,
    "metodo_pago" "GastoMetodoPago" NOT NULL DEFAULT 'efectivo',
    "descripcion" VARCHAR(500),
    "comprobante_ruc" BOOLEAN NOT NULL DEFAULT false,
    "recurrente" BOOLEAN NOT NULL DEFAULT false,
    "estado" "GastoEstado" NOT NULL DEFAULT 'pendiente',
    "registrado_por_id" BIGINT NOT NULL,
    "aprobado_por_id" BIGINT,
    "aprobado_at" TIMESTAMPTZ(6),
    "deleted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gasto_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "gasto_empresa_id_fecha_idx" ON "gasto"("empresa_id", "fecha");

-- CreateIndex
CREATE INDEX "gasto_empresa_id_estado_idx" ON "gasto"("empresa_id", "estado");

-- CreateIndex
CREATE INDEX "gasto_empresa_id_categoria_gasto_id_idx" ON "gasto"("empresa_id", "categoria_gasto_id");

-- CreateIndex
CREATE INDEX "gasto_sucursal_id_idx" ON "gasto"("sucursal_id");

-- CreateIndex
CREATE INDEX "gasto_deleted_at_idx" ON "gasto"("deleted_at");

-- AddForeignKey
ALTER TABLE "gasto" ADD CONSTRAINT "gasto_empresa_id_fkey" FOREIGN KEY ("empresa_id") REFERENCES "empresa"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gasto" ADD CONSTRAINT "gasto_sucursal_id_fkey" FOREIGN KEY ("sucursal_id") REFERENCES "sucursal"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gasto" ADD CONSTRAINT "gasto_categoria_gasto_id_fkey" FOREIGN KEY ("categoria_gasto_id") REFERENCES "categoria_gasto"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gasto" ADD CONSTRAINT "gasto_registrado_por_id_fkey" FOREIGN KEY ("registrado_por_id") REFERENCES "usuario"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gasto" ADD CONSTRAINT "gasto_aprobado_por_id_fkey" FOREIGN KEY ("aprobado_por_id") REFERENCES "usuario"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Modulo disponible en todos los planes
INSERT INTO "plan_modulo" ("plan_codigo", "module_key", "enabled")
SELECT "plan_codigo", 'gastos', true FROM "plan"
ON CONFLICT ("plan_codigo", "module_key") DO NOTHING;

-- Habilitar el modulo en todas las empresas existentes
INSERT INTO "empresa_modulo_plan" ("empresa_id", "module_key", "enabled")
SELECT "id", 'gastos', true FROM "empresa"
ON CONFLICT ("empresa_id", "module_key") DO NOTHING;

-- Asignar el modulo a los usuarios existentes
INSERT INTO "empresa_usuario_modulo" ("empresa_usuario_id", "module_key")
SELECT "id", 'gastos' FROM "empresa_usuario"
ON CONFLICT ("empresa_usuario_id", "module_key") DO NOTHING;
