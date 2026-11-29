// ============================================
// CHECKOUT.JS - Cobro: descuento, forma de pago, efectivo y cambio
// ============================================
// El servidor (complete_sale) recalcula precios y totales con los datos de la base.
// Aquí solo se manda (producto, presentación, cantidad) y el total que vio el cajero:
// si el precio cambió mientras tanto, el servidor rechaza con PRICE_CHANGED.
import { $, notify, escapeHtml, requireOnline, openModal, closeModal, logger } from './utils.js';
import { sb, PAYMENT_METHODS } from './config.js';
import {
    resolveCart, currentDiscount, discountState, clearCart, renderCart, renderSummary, pruneCart
} from './cart.js';
import { cartTotals, stockIssues, quickCashOptions, money, formatInt } from './presentations.js';
import { applyStockDelta, cargarInventario } from './products.js';
import { showReceipt } from './receipt.js';

const state = { method: 'efectivo', received: '', allowNegative: false, busy: false, requestId: null };

// Intento de cobro cuyo resultado se desconoce (red caída). Si el cajero cierra y vuelve a
// abrir el cobro con el MISMO carrito, se reutiliza el request_id: si la venta sí se había
// guardado, el servidor devuelve esa misma venta en lugar de registrar otra.
let pending = null;   // { sig, id }
const signature = (t) => t.lines.map(l => `${l.key}x${l.qty}`).join('|') + `|${t.total}`;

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

    state.method = 'efectivo';
    state.received = '';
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
    $('coCashBox').hidden = !cash;

    const confirmBtn = $('coConfirm');
    let ok = true;

    if (cash) {
        // Campo vacío = pago exacto
        const received = state.received === '' ? t.total : Number(state.received);
        const diff = received - t.total;
        ok = diff >= 0;

        $('coChangeBox').classList.toggle('short', !ok);
        $('coChangeLabel').textContent = ok ? 'Cambio' : 'Faltan';
        $('coChange').textContent = money(Math.abs(diff));

        $('coQuick').innerHTML = quickCashOptions(t.total).map(v =>
            `<button type="button" class="quick-btn" data-cash="${v}">${v === Math.round(t.total) ? 'Exacto' : money(v)}</button>`
        ).join('');
    }

    confirmBtn.disabled = !ok || state.busy;
    $('coConfirmLabel').textContent = `Registrar venta · ${money(t.total)}`;
}

// ── Confirmar ────────────────────────────────────────────────

const ERRORS = {
    INSUFFICIENT_PAYMENT: 'El efectivo recibido no cubre el total.',
    INVALID_DISCOUNT: 'El descuento no es válido.',
    NO_PRICE: 'Un producto no tiene precio de venta. Defínelo en Recepción.',
    INVALID_QTY: 'Hay una cantidad no válida en el carrito.',
    EMPTY_SALE: 'El carrito está vacío.'
};
const KNOWN_CODES = [...Object.keys(ERRORS), 'INSUFFICIENT_STOCK', 'PRICE_CHANGED', 'PRODUCT_NOT_FOUND', 'PRESENTATION_NOT_FOUND'];
const errorCode = (msg) => KNOWN_CODES.find(code => String(msg).includes(code));

export async function confirmSale(e) {
    e?.preventDefault();
    if (state.busy) return;

    const t = currentTotals();
    if (t.lines.length === 0) return;
    if (!requireOnline()) return;

    const cash = state.method === 'efectivo';
    const received = cash ? (state.received === '' ? t.total : Number(state.received)) : t.total;
    if (cash && !(received >= t.total)) { notify(ERRORS.INSUFFICIENT_PAYMENT, 'error'); return; }

    state.busy = true;
    pending = { sig: signature(t), id: state.requestId };
    $('coConfirm').disabled = true;
    $('coConfirmLabel').textContent = 'Registrando…';
    let retryWithNegative = false;

    try {
        const { data: sale, error } = await sb.rpc('pos_complete_sale', {
            p_items: t.lines.map(l => ({ product_id: l.product.id, code_id: l.pres.codeId, qty: l.qty })),
            p_payment_method: state.method,
            p_amount_received: received,
            p_discount: t.discount,
            p_expected_total: t.total,
            p_allow_negative: state.allowNegative,
            p_request_id: state.requestId
        });
        if (error) throw error;

        // ── Éxito: la venta quedó guardada ──
        pending = null;
        applyStockDelta(sale.items, -1);
        closeModal('checkoutModal');
        clearCart();
        state.requestId = null;
        showReceipt(sale, { justSold: true });

    } catch (err) {
        const msg = err?.message || String(err);
        const code = errorCode(msg);
        logger.error('Error al registrar la venta: ' + msg);
        if (code) pending = null;   // el servidor respondió y la venta NO se guardó

        if (code === 'INSUFFICIENT_STOCK') {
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
        state.received = '';
        $('coReceived').value = '';
        refresh();
        if (state.method === 'efectivo') $('coReceived').focus();
        else $('coConfirm').focus();
    }));

    $('coReceived').addEventListener('input', (e) => { state.received = e.target.value.trim(); refresh(); });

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
