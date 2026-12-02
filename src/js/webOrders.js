// ============================================
// WEBORDERS.JS - Pedidos que llegan de la tienda virtual
// ============================================
// La tienda guarda cada pedido en pending_orders (ver supabase-pedidos-web.sql). Aquí el
// cajero los ve llegar en vivo, escribe al cliente, los cobra o los cancela.
// Cobrar = cargar el pedido en la venta y usar el cobro normal: al registrar, el servidor
// descuenta el stock y cierra el pedido en la misma operación (pos_complete_web_order).
import { $, escapeHtml, notify, logger, requireOnline, timeFmt, dateTimeFmt } from './utils.js';
import { sb, cart } from './config.js';
import { getProduct } from './products.js';
import { money, formatInt } from './presentations.js';
import { loadWebOrder, clearCart, webOrderState } from './cart.js';
import {
    orderDelivery, ageLabel, isReservationExpired, customerWhatsAppUrl,
    checkOrderLines, cartFromOrder, orderRef, RESERVATION_HOURS
} from './webOrdersLogic.js';

const BASE_TITLE = document.title;
const state = { filter: 'pending', orders: new Map(), loading: false, seq: 0, pendingCount: 0, onOpenSale: () => {} };

// ── Contador y aviso ─────────────────────────────────────────

function paintBadge() {
    const n = state.pendingCount;
    const badge = $('webOrdersBadge');
    if (badge) { badge.textContent = n > 99 ? '99+' : String(n); badge.hidden = n === 0; }
    document.title = n > 0 ? `(${n}) ${BASE_TITLE}` : BASE_TITLE;
}

/** Cuenta los pedidos pendientes (para el globo de la pestaña). Falla en silencio. */
export async function refreshWebOrdersBadge() {
    try {
        const { count, error } = await sb.from('pending_orders')
            .select('id', { count: 'exact', head: true }).eq('status', 'pending');
        if (error) throw error;
        state.pendingCount = count || 0;
        paintBadge();
    } catch (e) {
        logger.warn('No se pudo contar los pedidos web: ' + (e.message || e));
    }
}

/** Pitido corto al llegar un pedido (el navegador lo puede bloquear hasta que haya un clic). */
function beep() {
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        const ctx = new Ctx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.frequency.value = 880;
        gain.gain.setValueAtTime(0.15, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);
        osc.start(); osc.stop(ctx.currentTime + 0.45);
        setTimeout(() => ctx.close(), 700);
    } catch { /* sin audio: no pasa nada */ }
}

/** Lo llama realtime.js cuando entra un pedido nuevo. */
export function onNewWebOrder(order) {
    const who = order?.customer_name ? ` de ${order.customer_name}` : '';
    notify(`Nuevo pedido web ${order?.order_number || ''}${who} · ${money(order?.total)}`);
    beep();
    onWebOrdersChanged();
}

let changeTimer = null;
/** Algo cambió en pending_orders: se actualiza el globo y, si la vista está abierta, la lista. */
export function onWebOrdersChanged() {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
        refreshWebOrdersBadge();
        if ($('viewPedidos')?.classList.contains('active')) cargarPedidosWeb(false);
    }, 300);
}

// ── Lista ────────────────────────────────────────────────────

const ISSUE_CHIPS = {
    missing: () => '<span class="chip chip-warn">Ya no existe</span>',
    stock:   (l) => `<span class="chip chip-warn">Stock: ${formatInt(Number(l.product?.quantity) || 0)} un.</span>`,
    price:   (l) => `<span class="chip chip-pack">Precio hoy ${money(l.product?.sale_price)}</span>`
};

function lineHtml(l) {
    const price = l.price !== null ? l.price : Number(l.product?.sale_price) || 0;
    return `
        <div class="wo-line${l.issues.length ? ' has-issue' : ''}">
            <span class="wo-qty">${formatInt(l.qty)}×</span>
            <span class="wo-name">${escapeHtml(l.name)}</span>
            <span class="wo-issues">${l.issues.map(k => ISSUE_CHIPS[k](l)).join('')}</span>
            <span class="wo-line-total">${money(price * l.qty)}</span>
        </div>`;
}

function orderHtml(o) {
    const pending = o.status === 'pending';
    const delivery = orderDelivery(o);
    const lines = checkOrderLines(o, getProduct);
    const active = webOrderState.order && webOrderState.order.id === String(o.id);
    const wa = customerWhatsAppUrl(o, money(o.total));

    const statusChip = o.status === 'completed' ? '<span class="chip chip-ok">Cobrado</span>'
        : o.status === 'cancelled' ? '<span class="chip chip-warn">Cancelado</span>'
        : o.confirmed_at ? '<span class="chip chip-ok">Confirmado con el cliente</span>'
        : '<span class="chip chip-pack">Por confirmar</span>';

    const customer = [
        o.customer_name && `<strong>${escapeHtml(o.customer_name)}</strong>`,
        o.customer_phone && escapeHtml(o.customer_phone),
        o.customer_address && escapeHtml(o.customer_address)
    ].filter(Boolean).join(' · ');

    const footer = pending ? `
        <footer class="wo-actions">
            ${wa ? `<a class="btn-secondary" href="${wa}" target="_blank" rel="noopener noreferrer">Escribir al cliente</a>` : ''}
            ${o.confirmed_at ? '' : '<button type="button" class="btn-secondary" data-act="confirm">Marcar confirmado</button>'}
            <button type="button" class="btn-danger" data-act="cancel">Cancelar pedido</button>
            <button type="button" class="btn-charge" data-act="charge">${active ? 'Seguir cobrando' : 'Cobrar'}</button>
        </footer>` : '';

    return `
        <article class="wo${pending ? '' : ' done'}${o.confirmed_at && pending ? ' confirmed' : ''}" data-id="${escapeHtml(o.id)}">
            <header class="wo-head">
                <div class="wo-id">
                    <strong class="wo-no">${escapeHtml(o.order_number)}</strong>
                    <span class="wo-time" title="${escapeHtml(dateTimeFmt.format(new Date(o.created_at)))}">${ageLabel(o)} · ${timeFmt.format(new Date(o.created_at))}</span>
                </div>
                <div class="wo-chips">
                    ${statusChip}
                    ${isReservationExpired(o) ? `<span class="chip chip-warn" title="Pasaron ${RESERVATION_HOURS} h: ya no aparta stock">Sin reserva de stock</span>` : ''}
                    ${active ? '<span class="chip">En la venta</span>' : ''}
                </div>
                <strong class="wo-total">${money(o.total)}</strong>
            </header>
            ${customer ? `<div class="wo-customer">${customer}</div>` : ''}
            ${o.notes ? `<div class="wo-notes">Nota: ${escapeHtml(o.notes)}</div>` : ''}
            <div class="wo-lines">${lines.map(lineHtml).join('')}</div>
            <div class="wo-sums">
                <span>Subtotal ${money(o.subtotal)}</span>
                ${delivery > 0 ? `<span>Domicilio ${money(delivery)}</span>` : ''}
            </div>
            ${o.status === 'cancelled' && o.cancel_reason ? `<div class="wo-notes">Motivo: ${escapeHtml(o.cancel_reason)}</div>` : ''}
            ${footer}
        </article>`;
}

function paint() {
    const list = $('webOrdersList');
    if (!list) return;
    const orders = [...state.orders.values()];
    if (orders.length === 0) {
        const pend = state.filter === 'pending';
        list.innerHTML = `<div class="h-empty"><div class="empty-icon"><svg class="i"><use href="#i-inbox"/></svg></div>
            <strong>${pend ? 'No hay pedidos pendientes' : 'Aún no hay pedidos atendidos'}</strong>
            <span>${pend ? 'Cuando un cliente pida desde la tienda aparecerá aquí al instante' : 'Los pedidos cobrados o cancelados aparecen aquí'}</span></div>`;
        return;
    }
    list.innerHTML = orders.map(orderHtml).join('');
}

export async function cargarPedidosWeb(showLoading = true) {
    const list = $('webOrdersList');
    if (!list) return;
    const seq = ++state.seq;
    state.loading = true;
    if (showLoading) list.innerHTML = '<div class="h-loading">Cargando…</div>';

    try {
        let q = sb.from('pending_orders').select('*');
        q = state.filter === 'pending'
            ? q.eq('status', 'pending').order('created_at', { ascending: true }).limit(200)
            : q.in('status', ['completed', 'cancelled']).order('created_at', { ascending: false }).limit(50);
        const { data, error } = await q;
        if (seq !== state.seq) return;            // llegó una petición más nueva
        if (error) throw error;
        state.orders = new Map(data.map(o => [String(o.id), o]));
        if (state.filter === 'pending') { state.pendingCount = data.length; paintBadge(); }
        paint();
    } catch (e) {
        if (seq !== state.seq) return;
        logger.error('Error cargando pedidos web: ' + (e.message || e));
        list.innerHTML = `<div class="h-empty"><div class="empty-icon"><svg class="i"><use href="#i-x"/></svg></div>
            <strong>No se pudieron cargar los pedidos</strong>
            <span>${/pending_orders|relation|does not exist/i.test(String(e.message))
                ? 'Falta ejecutar supabase-pedidos-web.sql en Supabase' : 'Revisa la conexión e inténtalo de nuevo'}</span></div>`;
    } finally {
        if (seq === state.seq) state.loading = false;
    }
}

// ── Acciones ─────────────────────────────────────────────────

function chargeOrder(order) {
    const { lines, missing } = cartFromOrder(order, getProduct);
    if (lines.length === 0) { notify('Ningún producto de este pedido existe ya en el inventario.', 'error'); return; }

    const sameOrder = webOrderState.order?.id === String(order.id);
    if (!sameOrder && cart.length > 0 &&
        !confirm('Hay una venta en curso. ¿Reemplazarla por este pedido web?')) return;

    if (!sameOrder) loadWebOrder(orderRef(order), lines);
    if (missing.length) notify(`No se cargó: ${missing.join(', ')} (ya no existe en el inventario).`, 'error');
    state.onOpenSale();
}

async function confirmOrder(order) {
    if (!requireOnline()) return;
    const { data, error } = await sb.from('pending_orders')
        .update({ confirmed_at: new Date().toISOString() })
        .eq('id', order.id).eq('status', 'pending').select();
    if (error) { notify('No se pudo marcar: ' + error.message, 'error'); return; }
    if (!data?.length) { notify('Este pedido ya no está pendiente.', 'error'); return cargarPedidosWeb(false); }
    state.orders.set(String(order.id), data[0]);
    paint();
}

async function cancelOrder(order) {
    if (!requireOnline()) return;
    if (!confirm(`¿Cancelar el pedido ${order.order_number}${order.customer_name ? ' de ' + order.customer_name : ''}?\n\nEl stock que tenía apartado queda libre.`)) return;
    const reason = prompt('Motivo de la cancelación (opcional):');
    if (reason === null) return;

    const { data, error } = await sb.from('pending_orders')
        .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), cancel_reason: reason.trim() || null })
        .eq('id', order.id).eq('status', 'pending').select();
    if (error) { notify('No se pudo cancelar: ' + error.message, 'error'); return; }
    if (!data?.length) notify('Este pedido ya había sido atendido.', 'error');
    else notify('Pedido cancelado');

    if (webOrderState.order?.id === String(order.id)) clearCart();   // estaba en la venta
    await cargarPedidosWeb(false);
    refreshWebOrdersBadge();
}

/** Al reabrir el POS con un pedido a medias: comprueba que siga pendiente. */
export async function revalidateActiveWebOrder() {
    const ref = webOrderState.order;
    if (!ref) return;
    try {
        const { data, error } = await sb.from('pending_orders').select('status').eq('id', ref.id).maybeSingle();
        if (error) throw error;
        if (!data || data.status !== 'pending') {
            clearCart();
            notify(`El pedido web ${ref.order_number} ya fue atendido o cancelado: se quitó de la venta.`, 'error');
        }
    } catch (e) {
        logger.warn('No se pudo comprobar el pedido en curso: ' + (e.message || e));
    }
}

/** Después de cobrar o cuando el servidor dice que el pedido ya no está pendiente. */
export function afterWebOrderChange() {
    refreshWebOrdersBadge();
    if ($('viewPedidos')?.classList.contains('active')) cargarPedidosWeb(false);
}

// ── Arranque ─────────────────────────────────────────────────

export function initWebOrders({ onOpenSale }) {
    state.onOpenSale = onOpenSale;

    document.querySelectorAll('[data-wofilter]').forEach(b => b.addEventListener('click', () => {
        state.filter = b.dataset.wofilter;
        document.querySelectorAll('[data-wofilter]').forEach(x => x.classList.toggle('active', x === b));
        cargarPedidosWeb(true);
    }));
    $('woRefresh')?.addEventListener('click', () => cargarPedidosWeb(true));

    $('webOrdersList')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]');
        const card = e.target.closest('.wo');
        const order = card && state.orders.get(card.dataset.id);
        if (!btn || !order) return;
        if (btn.dataset.act === 'charge') chargeOrder(order);
        else if (btn.dataset.act === 'confirm') confirmOrder(order);
        else if (btn.dataset.act === 'cancel') cancelOrder(order);
    });

    // "Soltar pedido" (en el aviso sobre el carrito de la venta)
    $('webOrderBanner')?.addEventListener('click', (e) => {
        if (!e.target.closest('[data-act="drop-web-order"]')) return;
        if (!confirm('¿Soltar este pedido? Se vacía la venta y el pedido sigue pendiente en la lista.')) return;
        clearCart();
        afterWebOrderChange();
    });

    refreshWebOrdersBadge();
}

