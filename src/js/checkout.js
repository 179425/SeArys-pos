// ============================================
// CHECKOUT.JS - Cobro: descuento, forma de pago, efectivo y cambio
// ============================================
// El servidor (complete_sale) recalcula precios y totales con los datos de la base.
// Aquí solo se manda (producto, presentación, cantidad) y el total que vio el cajero:
// si el precio cambió mientras tanto, el servidor rechaza con PRICE_CHANGED.
import { $, notify, escapeHtml, requireOnline, openModal, closeModal, logger } from './utils.js';
import { sb, PAYMENT_METHODS } from './config.js';
import {
    resolveCart, currentDiscount, discountState, clearCart, renderCart, renderSummary, pruneCart, webOrderState
} from './cart.js';
import { afterWebOrderChange } from './webOrders.js';
import { orderErrorCode } from './webOrdersLogic.js';
import { cartTotals, stockIssues, quickCashOptions, evaluatePayments, money, formatInt } from './presentations.js';
import { applyStockDelta, refreshStock, cargarInventario } from './products.js';
import { showReceipt } from './receipt.js';

const state = { method: 'efectivo', received: '', mix: { efectivo: '', tarjeta: '', transferencia: '' }, allowNegative: false, busy: false, requestId: null };

// Intento de cobro cuyo resultado se desconoce (red caída). Si el cajero cierra y vuelve a
// abrir el cobro con el MISMO carrito, se reutiliza el request_id: si la venta sí se había
// guardado, el servidor devuelve esa misma venta en lugar de registrar otra.
let pending = null;   // { sig, id }
const signature = (t) => (webOrderState.order?.id ?? '') + '#' + t.lines.map(l => `${l.key}x${l.qty}`).join('|') + `|${t.total}`;

const newRequestId = () =>
    (globalThis.crypto?.randomUUID?.() ?? `r-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

function currentTotals() {
    const lines = resolveCart();
    const sub = cartTotals(lines).subtotal;
    return { lines, ...cartTotals(lines, currentDiscount(sub)) };
}

// ── Abrir ────────────────────────────────────────────────────

export function openCheckout() {
    if (state.busy) return;
    const lines = resolveCart();
    if (lines.length === 0) { notify('Agrega productos antes de cobrar', 'error'); return; }

    state.allowNegative = false;
    const issues = stockIssues(lines);
    if (issues.length) {
        const detail = issues.map(i => `• ${i.name}: se necesitan ${formatInt(i.needed)} un. y hay ${formatInt(i.available)}`).join('\n');
        if (!confirm(`Stock insuficiente:\n${detail}\n\n¿Vender de todas formas? El inventario quedará en negativo.`)) return;
        state.allowNegative = true;
    }

    const web = webOrderState.order;
    $('checkoutTitle').textContent = web ? `Cobrar pedido web ${web.order_number}` : 'Cobrar';

    state.method = 'efectivo';
    state.received = '';
    state.mix = { efectivo: '', tarjeta: '', transferencia: '' };
    $('coReceived').value = '';
    document.querySelectorAll('[data-mix]').forEach(i => { i.value = ''; });
    const sig = signature(currentTotals());
    state.requestId = pending && pending.sig === sig ? pending.id : newRequestId();

    $('coDiscount').value = discountState.value || '';
    refresh();
    openModal('checkoutModal');
    setTimeout(() => $('coReceived')?.focus(), 60);
}

export function closeCheckout() {
    if (state.busy) return;
    closeModal('checkoutModal');
}

// ── Pantalla del cobro ───────────────────────────────────────

/** Lo que entrega el cliente según el modo de pago: [{ method, amount }] */
function paymentEntries(total) {
    if (state.method === 'mixto') {
        return Object.entries(state.mix).map(([method, v]) => ({ method, amount: Number(v) || 0 }));
    }
    if (state.method === 'efectivo') {
        // Campo vacío = pago exacto
        return [{ method: 'efectivo', amount: state.received === '' ? total : Number(state.received) || 0 }];
    }
    return [{ method: state.method, amount: total }];
}

function refresh() {
    const t = currentTotals();
    $('coSubtotal').textContent = money(t.subtotal);
    $('coDiscountLine').textContent = t.discount > 0 ? '-' + money(t.discount) : money(0);
    $('coTotal').textContent = money(t.total);
    $('coUnits').textContent = formatInt(t.units);

    document.querySelectorAll('[data-dmode]').forEach(b => b.classList.toggle('active', b.dataset.dmode === discountState.mode));
    document.querySelectorAll('[data-method]').forEach(b => {
        const on = b.dataset.method === state.method;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', String(on));
    });

    const cash = state.method === 'efectivo';
    const mix = state.method === 'mixto';
    $('coCashBox').hidden = !cash;
    $('coMixBox').hidden = !mix;
    $('coChangeBox').hidden = !(cash || mix);

    const ev = evaluatePayments(t.total, paymentEntries(t.total));

    if (cash || mix) {
        const box = $('coChangeBox');
        box.classList.toggle('short', !ev.ok);
        if (ev.ok) {
            $('coChangeLabel').textContent = 'Cambio';
            $('coChange').textContent = money(ev.change);
        } else if (ev.reason === 'NONCASH_EXCEEDS_TOTAL') {
            $('coChangeLabel').textContent = 'Tarjeta/transferencia pasan del total por';
            $('coChange').textContent = money(ev.excess);
        } else {
            $('coChangeLabel').textContent = 'Faltan';
            $('coChange').textContent = money(ev.remaining);
        }
    }

    if (cash) {
        $('coQuick').innerHTML = quickCashOptions(t.total).map(v =>
            `<button type="button" class="quick-btn" data-cash="${v}">${v === Math.round(t.total) ? 'Exacto' : money(v)}</button>`
        ).join('');
    }

    $('coConfirm').disabled = !ev.ok || state.busy;
    $('coConfirmLabel').textContent = `Registrar venta · ${money(t.total)}`;
}

// ── Confirmar ────────────────────────────────────────────────

const ERRORS = {
    INSUFFICIENT_PAYMENT: 'El efectivo recibido no cubre el total.',
    INVALID_DISCOUNT: 'El descuento no es válido.',
    NO_PRICE: 'Un producto no tiene precio de venta. Defínelo en Recepción.',
    INVALID_QTY: 'Hay una cantidad no válida en el carrito.',
    EMPTY_SALE: 'El carrito está vacío.',
    NONCASH_EXCEEDS_TOTAL: 'Tarjeta y transferencia no pueden superar el total (no dan cambio). Ajusta los montos.',
    INVALID_PAYMENT_AMOUNT: 'Hay un monto de pago no válido.',
    INVALID_PAYMENT_METHOD: 'La forma de pago no es válida.'
};
const KNOWN_CODES = [...Object.keys(ERRORS), 'INSUFFICIENT_STOCK', 'PRICE_CHANGED', 'PRODUCT_NOT_FOUND', 'PRESENTATION_NOT_FOUND'];
const errorCode = (msg) => KNOWN_CODES.find(code => String(msg).includes(code));

export async function confirmSale(e) {
    e?.preventDefault();
    if (state.busy) return;

    const t = currentTotals();
    if (t.lines.length === 0) return;
    if (!requireOnline()) return;

    const ev = evaluatePayments(t.total, paymentEntries(t.total));
    if (!ev.ok) { notify(ev.reason === 'SHORT' ? ERRORS.INSUFFICIENT_PAYMENT : ERRORS.NONCASH_EXCEEDS_TOTAL, 'error'); return; }
    const payments = paymentEntries(t.total).filter(p => p.amount > 0);

    state.busy = true;
    pending = { sig: signature(t), id: state.requestId };
    $('coConfirm').disabled = true;
    $('coConfirmLabel').textContent = 'Registrando…';
    let retryWithNegative = false;

    try {
        const params = {
            p_items: t.lines.map(l => ({ product_id: l.product.id, code_id: l.pres.codeId, qty: l.qty })),
            p_payments: payments,
            p_discount: t.discount,
            p_expected_total: t.total,
            p_allow_negative: state.allowNegative,
            p_request_id: state.requestId
        };
        // Un pedido web se cobra con su propia función: registra la venta, descuenta el stock
        // y marca el pedido como cobrado en la MISMA transacción (todo o nada).
        const web = webOrderState.order;
        const { data: sale, error } = web
            ? await sb.rpc('pos_complete_web_order', { p_order_id: web.id, ...params })
            : await sb.rpc('pos_complete_sale', params);
        if (error) throw error;

        // ── Éxito: la venta quedó guardada ──
        pending = null;
        closeModal('checkoutModal');
        clearCart();
        state.requestId = null;
        showReceipt(sale, { justSold: true });
        syncStockAfter(sale.items, -1);
        if (web) afterWebOrderChange();

    } catch (err) {
        const msg = err?.message || String(err);
        const code = errorCode(msg);
        logger.error('Error al registrar la venta: ' + msg);
        const orderCode = orderErrorCode(msg);
        if (code || orderCode) pending = null;   // el servidor respondió y la venta NO se guardó

        if (orderCode) {
            // Otro puesto (o el mismo, en otra pestaña) ya cobró o canceló este pedido.
            notify('Este pedido web ya fue cobrado o cancelado. Se quitó de la venta.', 'error');
            closeModal('checkoutModal');
            clearCart();
            afterWebOrderChange();
        } else if (/Could not find the function.*pos_complete_web_order/i.test(msg)) {
            notify('Falta instalar los pedidos web en Supabase: ejecuta supabase-pedidos-web.sql en el SQL Editor (README, paso 2).', 'error');
        } else if (code === 'INSUFFICIENT_STOCK') {
            const name = msg.split('INSUFFICIENT_STOCK:')[1]?.trim() || 'un producto';
            // Otro puesto vendió mientras tanto: el cajero decide.
            retryWithNegative = confirm(`Stock insuficiente de «${name}».\n\n¿Vender de todas formas? El inventario quedará en negativo.`);
            if (retryWithNegative) state.allowNegative = true;
        } else if (code === 'PRICE_CHANGED') {
            notify('Los precios cambiaron mientras cobrabas. Revisa el total y vuelve a cobrar.', 'error');
            await refreshInventorySilently();
        } else if (code === 'PRODUCT_NOT_FOUND' || code === 'PRESENTATION_NOT_FOUND') {
            notify('Un producto o presentación ya no existe. Se actualizó el carrito.', 'error');
            await refreshInventorySilently();
            pruneCart();
            if (resolveCart().length === 0) closeModal('checkoutModal');
        } else if (code && ERRORS[code]) {
            notify(ERRORS[code], 'error');
        } else {
            // Red caída o error desconocido: NO se sabe si la venta se guardó.
            // Reintentar con el mismo request_id es seguro: no se duplica.
            notify('No se pudo confirmar la venta: ' + msg + '. Puedes volver a intentarlo: no se duplicará.', 'error');
        }
    } finally {
        state.busy = false;
        if ($('checkoutModal')?.classList.contains('active')) refresh();
    }

    if (retryWithNegative) return confirmSale();
}

/** Tras vender: lee el stock real de esos productos. Si falla la lectura, resta localmente. */
async function syncStockAfter(items, sign) {
    const ok = await refreshStock(items.map(i => i.product_id));
    if (!ok) applyStockDelta(items, sign);
    renderCart();
}

export function refreshCheckoutIfOpen() {
    if ($('checkoutModal')?.classList.contains('active') && !state.busy) refresh();
}

async function refreshInventorySilently() {
    try { await cargarInventario(); renderCart(); if ($('checkoutModal')?.classList.contains('active')) refresh(); }
    catch (e) { logger.warn('No se pudo refrescar el inventario: ' + e.message); }
}

// ── Eventos ──────────────────────────────────────────────────

export function initCheckout() {
    $('checkoutForm').addEventListener('submit', confirmSale);
    $('coCancel').addEventListener('click', closeCheckout);
    $('coClose').addEventListener('click', closeCheckout);

    document.querySelectorAll('[data-method]').forEach(b => b.addEventListener('click', () => {
        state.method = b.dataset.method;
        refresh();
        if (state.method === 'efectivo') $('coReceived').focus();
        else if (state.method === 'mixto') $('coMixEfectivo').focus();
        else $('coConfirm').focus();
    }));

    $('coReceived').addEventListener('input', (e) => { state.received = e.target.value.trim(); refresh(); });

    // Pago mixto: cada campo guarda su monto; "Resto" completa con lo que falta
    document.querySelectorAll('[data-mix]').forEach(input => input.addEventListener('input', () => {
        state.mix[input.dataset.mix] = input.value.trim();
        refresh();
    }));
    document.querySelectorAll('[data-fill]').forEach(btn => btn.addEventListener('click', () => {
        const method = btn.dataset.fill;
        const total = currentTotals().total;
        const others = Object.entries(state.mix).filter(([m]) => m !== method).reduce((a, [, v]) => a + (Number(v) || 0), 0);
        const rest = Math.max(0, Math.round(total - others));
        state.mix[method] = rest ? String(rest) : '';
        document.querySelector(`[data-mix="${method}"]`).value = state.mix[method];
        refresh();
    }));

    $('coQuick').addEventListener('click', (e) => {
        const b = e.target.closest('[data-cash]');
        if (!b) return;
        state.received = b.dataset.cash;
        $('coReceived').value = b.dataset.cash;
        refresh();
        $('coConfirm').focus();
    });

    document.querySelectorAll('[data-dmode]').forEach(b => b.addEventListener('click', () => {
        discountState.mode = b.dataset.dmode;
        applyDiscountInput();
    }));
    $('coDiscount').addEventListener('input', applyDiscountInput);
}

function applyDiscountInput() {
    discountState.value = Math.max(0, Number($('coDiscount').value) || 0);
    $('coDiscount').max = discountState.mode === 'percent' ? 100 : '';
    refresh();
    renderSummary();   // el resumen lateral también refleja el descuento
}
