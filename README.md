# SeArys Punto de Venta

POS web y de escritorio (mínimo 1024 px) que usa la **misma base de Supabase** que SeArys Recepción:
mismos `products` y `product_codes`. Vende por presentaciones: unidad, caja, display, paquete.

## Puesta en marcha

1. **Base de datos** – en el SQL Editor de Supabase ejecuta `supabase-pos.sql` (una vez; se puede repetir).
   Crea la tabla `pos_sales` y las funciones `pos_complete_sale` y `pos_void_sale`. No toca tus tablas actuales.
   Requiere que ya hayas corrido el SQL de códigos de la recepción (`product_codes`).
2. **Pedidos de la tienda web** – ejecuta también `supabase-pedidos-web.sql` (después del anterior; también se puede repetir).
   Prepara la tabla `pending_orders` y crea `web_create_order` (la usa la tienda) y `pos_complete_web_order` (la usa el POS).
3. `npm install` y luego `npm run dev` (o `npm run build` para publicar; el workflow de GitHub Pages ya viene incluido).
4. Datos del recibo (nombre, NIT, dirección): `src/js/config.js` → `BUSINESS`.

## Cómo vende por presentaciones

- El código de **unidad** (`products.barcode`) agrega 1 unidad.
- El código de **caja/display/paquete** agrega UNA línea de esa presentación, con su precio (`product_codes.price`);
  sin precio propio se cobra `unidades × precio de la unidad`.
- El stock siempre se descuenta en **unidades**: 2 cajas ×12 = 24.
- `5*código` agrega 5. Al buscar por nombre, cada resultado trae botones por presentación.

## Pago mixto
En el cobro, **Mixto** reparte el total entre efectivo, tarjeta y transferencia (el botón *Resto* completa lo que falta).
Tarjeta y transferencia no pueden pasar del total (no dan cambio); el cambio sale solo del efectivo.
El resumen del día reparte cada venta mixta en el medio que realmente cobró.

## Stock en vivo
El POS escucha los cambios de `products` y `product_codes` con Supabase Realtime: el stock y los precios se
actualizan solos cuando otro puesto vende o Recepción registra algo. `supabase-pos.sql` agrega esas tablas a la
publicación `supabase_realtime`. Si todo va bien, la barra superior dice **En línea · en vivo**. Si Realtime no
está disponible el POS sigue funcionando: refresca el inventario cada 5 minutos y tras cada venta.

## Pedidos de la tienda web
La pestaña **Pedidos web** muestra lo que piden los clientes desde la tienda, en vivo (globo con el número de pendientes,
aviso y pitido al llegar uno). Cada pedido trae cliente, teléfono, dirección, notas y sus productos, y señala lo que cambió
desde que se pidió: producto agotado o borrado, o precio distinto.

- **Escribir al cliente**: abre WhatsApp con un mensaje listo para confirmar el pedido. **Marcar confirmado** deja constancia
  de que ya hablaron (los pedidos llegan *por confirmar*: el cliente aún no ha hablado con el negocio).
- **Cobrar**: carga el pedido en la venta y se cobra con el cobro de siempre (descuento, efectivo, mixto…). Si el cajero quita un
  producto agotado o cambia una cantidad, se cobra lo que quede. Al registrar, `pos_complete_web_order` descuenta el stock y marca el
  pedido *cobrado* **en la misma operación**: nunca queda una venta cobrada con el pedido todavía pendiente.
- **Cancelar pedido**: lo marca cancelado (con motivo) y libera el stock que tenía apartado.
- **Atendidos**: historial de los últimos pedidos cobrados o cancelados.

**Stock apartado.** Un pedido pendiente aparta stock durante 24 h (`web_create_order`): la tienda no deja pedir lo que ya
prometió otro cliente. El inventario real solo baja cuando el POS cobra. Pasadas 24 h sin atenderlo, el pedido deja de apartar.

**Domicilio.** El total del pedido puede incluir domicilio; la venta del POS solo suma productos. El aviso sobre el carrito
lo recuerda para cobrarlo aparte.

**RLS.** Cuando actives RLS, el POS necesita iniciar sesión (Auth) y una política para `pending_orders` (ejemplo al final de
`supabase-pedidos-web.sql`).

## Atajos
`F2` buscar · `F4` cobrar · `Enter` agrega / registra · `Esc` cierra.

## Pruebas
`npm test` (presentaciones y totales, lógica de pedidos web y la pantalla de pedidos de punta a punta).

El POS no crea ni edita productos ni precios: eso sigue en Recepción.
