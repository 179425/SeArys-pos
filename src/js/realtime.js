// ============================================
// REALTIME.JS - Stock y precios en vivo (Supabase Realtime)
// ============================================
// Requiere que products y product_codes estén en la publicación `supabase_realtime`
// (supabase-pos.sql lo hace). Si Realtime no está disponible, el POS sigue funcionando:
// el inventario se refresca cada 5 minutos y tras cada venta.
import { sb } from './config.js';
import { logger } from './utils.js';
import { applyProductChange } from './products.js';

const TABLE = (table, event = '*') => ({ event, schema: 'public', table });

/** onChange: algo del inventario cambió en memoria (volver a pintar).
 *  onReload: hay que recargar el inventario completo (producto nuevo/borrado, presentaciones). */
export function startRealtime({ onChange, onReload, onStatus }) {
    let wasSubscribed = false;
    let reloadTimer = null;
    let changeTimer = null;

    const scheduleReload = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(onReload, 1500); };
    const scheduleChange = () => { clearTimeout(changeTimer); changeTimer = setTimeout(onChange, 150); };

    return sb.channel('pos-inventory')
        .on('postgres_changes', TABLE('products', 'UPDATE'), (payload) => {
            if (applyProductChange(payload.new) === 'unknown') scheduleReload();
            else scheduleChange();
        })
        .on('postgres_changes', TABLE('products', 'INSERT'), scheduleReload)
        .on('postgres_changes', TABLE('products', 'DELETE'), scheduleReload)
        .on('postgres_changes', TABLE('product_codes'), scheduleReload)
        .subscribe((status, err) => {
            if (status === 'SUBSCRIBED') {
                // Si hubo un corte, se pudieron perder avisos: se sincroniza todo al volver.
                if (wasSubscribed) onReload();
                wasSubscribed = true;
                onStatus?.(true);
            } else if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) {
                logger.warn(`Realtime: ${status}${err ? ' - ' + err.message : ''}`);
                onStatus?.(false);
            }
        });
}

/** Pedidos de la tienda virtual: avisa al instante cuando llega uno nuevo o cambia alguno.
 *  Si Realtime no está disponible, main.js refresca el contador cada minuto. */
export function startOrdersRealtime({ onNew, onChange }) {
    return sb.channel('pos-web-orders')
        .on('postgres_changes', TABLE('pending_orders', 'INSERT'), (payload) => onNew(payload.new))
        .on('postgres_changes', TABLE('pending_orders', 'UPDATE'), () => onChange())
        .on('postgres_changes', TABLE('pending_orders', 'DELETE'), () => onChange())
        .subscribe((status, err) => {
            if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) {
                logger.warn(`Realtime de pedidos web: ${status}${err ? ' - ' + err.message : ''}`);
            }
        });
}
