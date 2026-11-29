# SeArys Punto de Venta

POS web y de escritorio (mínimo 1024 px) que usa la **misma base de Supabase** que SeArys Recepción:
mismos `products` y `product_codes`. Vende por presentaciones: unidad, caja, display, paquete.

## Puesta en marcha

1. **Base de datos** – en el SQL Editor de Supabase ejecuta `supabase-pos.sql` (una vez; se puede repetir).
   Crea la tabla `pos_sales` y las funciones `pos_complete_sale` y `pos_void_sale`. No toca tus tablas actuales.
   Requiere que ya hayas corrido el SQL de códigos de la recepción (`product_codes`).
2. `npm install` y luego `npm run dev` (o `npm run build` para publicar; el workflow de GitHub Pages ya viene incluido).
3. Datos del recibo (nombre, NIT, dirección): `src/js/config.js` → `BUSINESS`.

## Cómo vende por presentaciones

- El código de **unidad** (`products.barcode`) agrega 1 unidad.
- El código de **caja/display/paquete** agrega UNA línea de esa presentación, con su precio (`product_codes.price`);
  sin precio propio se cobra `unidades × precio de la unidad`.
- El stock siempre se descuenta en **unidades**: 2 cajas ×12 = 24.
- `5*código` agrega 5. Al buscar por nombre, cada resultado trae botones por presentación.

## Atajos
`F2` buscar · `F4` cobrar · `Enter` agrega / registra · `Esc` cierra.

## Pruebas
`npm test` (lógica de presentaciones y totales).

El POS no crea ni edita productos ni precios: eso sigue en Recepción.
