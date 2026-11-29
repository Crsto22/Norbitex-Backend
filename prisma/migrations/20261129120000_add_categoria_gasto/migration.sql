-- CreateTable
CREATE TABLE "categoria_gasto" (
    "id" BIGSERIAL NOT NULL,
    "empresa_id" BIGINT NOT NULL,
    "nombre" VARCHAR(120) NOT NULL,
    "nombre_key" VARCHAR(140) NOT NULL,
    "descripcion" VARCHAR(500),
    "color" VARCHAR(20) NOT NULL DEFAULT '#101d69',
    "presupuesto_mensual" DECIMAL(12,2),
    "activo" BOOLEAN NOT NULL DEFAULT true,
    "deleted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "categoria_gasto_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "categoria_gasto_empresa_id_nombre_key_key" ON "categoria_gasto"("empresa_id", "nombre_key");

-- CreateIndex
CREATE INDEX "categoria_gasto_empresa_id_idx" ON "categoria_gasto"("empresa_id");

-- CreateIndex
CREATE INDEX "categoria_gasto_deleted_at_idx" ON "categoria_gasto"("deleted_at");

-- AddForeignKey
ALTER TABLE "categoria_gasto" ADD CONSTRAINT "categoria_gasto_empresa_id_fkey" FOREIGN KEY ("empresa_id") REFERENCES "empresa"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Modulo disponible en todos los planes
INSERT INTO "plan_modulo" ("plan_codigo", "module_key", "enabled")
SELECT "plan_codigo", 'categorias-gastos', true FROM "plan"
ON CONFLICT ("plan_codigo", "module_key") DO NOTHING;

-- Habilitar el modulo en todas las empresas existentes
INSERT INTO "empresa_modulo_plan" ("empresa_id", "module_key", "enabled")
SELECT "id", 'categorias-gastos', true FROM "empresa"
ON CONFLICT ("empresa_id", "module_key") DO NOTHING;

-- Asignar el modulo a los usuarios existentes (asignable a cualquiera)
INSERT INTO "empresa_usuario_modulo" ("empresa_usuario_id", "module_key")
SELECT "id", 'categorias-gastos' FROM "empresa_usuario"
ON CONFLICT ("empresa_usuario_id", "module_key") DO NOTHING;
