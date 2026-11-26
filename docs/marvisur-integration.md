# Integracion de agencias Marvisur

Marvisur se integra como tercer catalogo de agencias (junto a Shalom y Olva).
El alcance es solo el catalogo y la seleccion de agencia de destino: no incluye
registro de guias, webhooks ni rastreo.

## Fuente

```
GET https://api.tracking-peru.com/v1/agencies?carrier=marvisur&page=N&per_page=100
```

- Sin API key.
- ~195 agencias en 2 paginas.
- Campos usados: `id`, `name`, `location.*`, `reference`, `geo.lat/lng`,
  `phones[]`, `hours`, `services`, `kind`, `synced_at`.

Particularidades frente a Olva:

- No trae `ubigeo` (`ubigeo_level: "none"`): la busqueda por ubigeo no aplica.
- `phones` es un arreglo; se guarda el primer telefono.
- `reference` si viene informado.
- `hours` viene como texto (`hours.text`), no estructurado.

## Sincronizacion

- Cron diario a las 03:15 (America/Lima): `CourierAgenciesService.syncDaily`.
- Manual: `POST /platform-admin/courier-agencies/sync` con
  `{ "courier": "MARVISUR" }` o sin `courier` para sincronizar todos.
- Estado: `GET /platform-admin/courier-agencies/sync-status`.

El proceso es full refresh: hace `upsert` por `(courier, externalId)`, marca
`activo: true` a las recibidas y `activo: false` a las que ya no vienen.
Si la fuente responde vacia o falla, se conserva el catalogo anterior.

Todas las agencias de Marvisur se guardan con `registrableDestino: true`
(igual que Olva). Si en el futuro se quieren excluir puntos internos
(`ALMACEN`, `REPARTO`, `CORPORATIVOS`), ajustar `normalizeMarvisur`.

## Uso en envios

- Metodo de envio: `MARVISUR` (`src/modules/envios-config/envios-config.service.ts`).
- Enlace publico:
  `GET /public/shipping-links/:code/agencies?agencia=MARVISUR&q=...&lat=...&lng=...`
- Al confirmar los datos se valida que la agencia exista y este activa en
  `agencia_courier`, y se copian sus datos a `venta_envio` (`agencia*`).
- Filtros de ventas: `GET /sales/deliveries?servicio=MARVISUR` y
  `?courier=MARVISUR`. Los contadores incluyen `marvisur`.
