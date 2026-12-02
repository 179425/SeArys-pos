// ============================================
// CART.JS - Carrito de venta
// ============================================
// Cada línea es { productId, codeId | null, qty }: un producto en UNA presentación.
// El mismo producto puede estar en varias líneas (1 unidad + 2 cajas). Los precios
// no se guardan: se leen del inventario actual cada vez (ver resolveLine).
import { $, escapeHtml, notify, logger } from './utils.js';
import { cart } from './config.js';
import { getProduct } from './products.js';
import {
    presentationsOf, resolveLine, stockNeeds, cartTotals, lineKey,
    formatInternalCode, pricePerUnit, money, formatInt
} from './presentations.js';

const SESSION_KEY = 'searys_pos_session';
const MAX_QTY = 9999;

// El descuento vive aquí porque el resumen lateral lo muestra y el cobro lo edita.
export const discountState = { mode: 'amount', value: 0 };

// Pedido web que se está cobrando en este momento (o null para una venta normal).
// Al cobrar se usa pos_complete_web_order, que cierra el pedido en la misma operación.
export const webOrderState = { order: null };   // { id, order_number, customer_name, subtotal, total }

/** Líneas listas para mostrar y cobrar. */
export function resolveCart() {
    const out = [];
    for (const l of cart) {
        const product = getProduct(l.productId);
        const line = product && resolveLine(product, l.codeId, l.qty);
        if (line) out.push(line);
    }
    return out;
}

// ── Agregar / cambiar / quitar ───────────────────────────────

/** Agrega `qty` de una presentación. `pres` viene de presentationsOf(product). */
export function addToCart(product, pres, qty = 1) {
    qty = Math.max(1, Math.floor(Number(qty)) || 1);
    if (!(pres.price > 0)) {
        notify(`${product.name}: ${pres.label} no tiene precio de venta. Defínelo en Recepción.`, 'error');
        return false;
    }

    const existing = cart.find(l => l.productId === product.id && (l.codeId ?? null) === pres.codeId);
    if (existing) existing.qty = Math.min(MAX_QTY, existing.qty + qty);
    else cart.push({ productId: product.id, codeId: pres.codeId, qty: Math.min(MAX_QTY, qty) });

    renderCart(lineKey(product.id, pres.codeId));
    return true;
}

function findLine(key) {
    return cart.find(l => lineKey(l.productId, l.codeId) === key);
}

export function setQty(key, qty) {
    const line = findLine(key);
    if (!line) return;
    const n = Math.floor(Number(qty));
    if (!(n >= 1)) { removeLine(key); return; }
    line.qty = Math.min(MAX_QTY, n);
    renderCart(key);
}

export const changeQty = (key, delta) => { const l = findLine(key); if (l) setQty(key, l.qty + delta); };

export function removeLine(key) {
    const i = cart.findIndex(l => lineKey(l.productId, l.codeId) === key);
    if (i !== -1) { cart.splice(i, 1); renderCart(); }
}

export function clearCart() {
    cart.length = 0;
    discountState.mode = 'amount';
    discountState.value = 0;
    webOrderState.order = null;
    renderCart();
}

/** Reemplaza la venta por las líneas de un pedido web y lo deja "enganchado" para cobrarlo. */
export function loadWebOrder(ref, lines) {
    cart.length = 0;
    cart.push(...lines);
    discountState.mode = 'amount';
    discountState.value = 0;
    webOrderState.order = ref;
    renderCart();
}

/** Quita líneas cuyo producto o presentación ya no existe (p. ej. se borraron en Recepción). */
export function pruneCart() {
    const before = cart.length;
    for (let i = cart.length - 1; i >= 0; i--) {
        const l = cart[i];
        const product = getProduct(l.productId);
        const ok = product && presentationsOf(product).some(p => p.codeId === (l.codeId ?? null));
        if (!ok) cart.splice(i, 1);
    }
    if (cart.length !== before) {
        notify('Se quitaron del carrito productos que ya no existen en el inventario', 'error');
    }
}

// ── Render ───────────────────────────────────────────────────

const EMPTY = `
    <div class="cart-empty">
        <div class="empty-icon"><svg class="i"><use href="#i-cart"/></svg></div>
        <strong>Aún no hay productos en la venta</strong>
        <span>Escanea un código o busca un producto. Cada caja o display escaneado se vende como presentación.</span>
    </div>`;

function rowHtml(l, index, needs) {
    const p = l.product;
    const isPack = l.pres.units > 1;
    const needed = needs.get(p.id) || 0;
    const stock = Number(p.quantity) || 0;
    const short = needed > stock;

    const chip = isPack
        ? `<span class="chip chip-pack">${escapeHtml(l.pres.label)}</span>`
        : `<span class="chip">Unidad</span>`;
    const code = p.internal_code != null ? `<span class="code-chip">${formatInternalCode(p.internal_code)}</span>` : '';
    const perUnit = isPack ? `<small>${money(pricePerUnit(l.pres))} c/u</small>` : '';
    const stockWarn = short
        ? `<span class="chip chip-warn" title="Se necesitan ${formatInt(needed)} unidades en total">Stock: ${formatInt(stock)} un.</span>`
        : '';

    return `
        <div class="cart-row${short ? ' short' : ''}" data-key="${escapeHtml(l.key)}">
            <span class="row-num">${index + 1}</span>
            <div class="row-main">
                <div class="row-name">${code}${escapeHtml(p.name)}</div>
                <div class="row-meta">${chip}${stockWarn}</div>
            </div>
            <div class="qty-box">
                <button type="button" class="qty-btn" data-act="dec" aria-label="Disminuir cantidad" ${l.qty <= 1 ? 'disabled' : ''}><svg class="i"><use href="#i-minus"/></svg></button>
                <input type="number" class="qty-input" data-act="qty" value="${l.qty}" min="1" max="${MAX_QTY}" step="1" inputmode="numeric" aria-label="Cantidad">
                <button type="button" class="qty-btn" data-act="inc" aria-label="Aumentar cantidad"><svg class="i"><use href="#i-plus"/></svg></button>
            </div>
            <div class="row-price">${money(l.unitPrice)}${perUnit}</div>
            <div class="row-total">${money(l.total)}</div>
            <button type="button" class="btn-icon btn-delete" data-act="del" aria-label="Quitar de la venta" title="Quitar"><svg class="i"><use href="#i-trash"/></svg></button>
        </div>`;
}

/** Redibuja el carrito. `flashKey` marca la línea que acaba de cambiar. */
export function renderCart(flashKey) {
    const box = $('cartList');
    if (!box) return;
    const lines = resolveCart();

    if (lines.length === 0) {
        box.innerHTML = EMPTY;
    } else {
        const needs = stockNeeds(lines);
        box.innerHTML = lines.map((l, i) => rowHtml(l, i, needs)).join('');
        if (flashKey) {
            const row = [...box.querySelectorAll('.cart-row')].find(r => r.dataset.key === flashKey);
            if (row) {
                row.classList.add('flash');
                row.scrollIntoView({ block: 'nearest' });
            }
        }
    }
    renderSummary(lines);
    renderWebOrderBanner(lines);
    saveSession();
}

/** Aviso sobre el carrito: qué pedido web se está cobrando y qué conviene saber de él. */
function renderWebOrderBanner(lines = resolveCart()) {
    const box = $('webOrderBanner');
    if (!box) return;
    const o = webOrderState.order;
    box.hidden = !o;
    if (!o) { box.innerHTML = ''; return; }

    const notes = [];
    const delivery = Math.round(o.total - o.subtotal);
    if (delivery > 0) notes.push(`Incluye domicilio de ${money(delivery)}: cóbralo aparte, la venta del POS solo suma productos.`);
    const sub = cartTotals(lines).subtotal;
    if (Math.abs(sub - o.subtotal) >= 1) notes.push(`Hoy los productos suman ${money(sub)}; el cliente vio ${money(o.subtotal)}.`);

    box.innerHTML = `
        <div class="wb-main">
            <strong>Pedido web ${escapeHtml(o.order_number)}</strong>
            ${o.customer_name ? `<span>· ${escapeHtml(o.customer_name)}</span>` : ''}
            ${notes.map(n => `<small>${escapeHtml(n)}</small>`).join('')}
        </div>
        <button type="button" class="btn-secondary" data-act="drop-web-order">Soltar pedido</button>`;
}

/** Descuento en pesos según lo escrito en el cobro (se recalcula si cambia el subtotal). */
export function currentDiscount(subtotal) {
    const v = Math.max(0, Number(discountState.value) || 0);
    const raw = discountState.mode === 'percent' ? subtotal * Math.min(v, 100) / 100 : v;
    return Math.min(Math.round(raw), Math.round(subtotal));
}

export function renderSummary(lines = resolveCart()) {
    const sub = cartTotals(lines).subtotal;
    const t = cartTotals(lines, currentDiscount(sub));

    $('sumUnits').textContent = formatInt(t.units);
    $('sumSubtotal').textContent = money(t.subtotal);
    $('sumDiscount').textContent = t.discount > 0 ? '-' + money(t.discount) : money(0);
    $('sumDiscountRow').classList.toggle('muted', t.discount === 0);
    $('sumTotal').textContent = money(t.total);

    const empty = lines.length === 0;
    $('chargeBtn').disabled = empty;
    $('clearBtn').disabled = empty;
    $('cartSummary').classList.toggle('empty-state', empty);
}

// ── Eventos del carrito (un solo listener) ───────────────────

export function initCartEvents(focusSearch) {
    const box = $('cartList');
    if (!box) return;

    box.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]');
        const row = e.target.closest('.cart-row');
        if (!btn || !row) return;
        const key = row.dataset.key;
        if (btn.dataset.act === 'inc') changeQty(key, +1);
        else if (btn.dataset.act === 'dec') changeQty(key, -1);
        else if (btn.dataset.act === 'del') removeLine(key);
    });

    box.addEventListener('change', (e) => {
        if (!e.target.matches('.qty-input')) return;
        const row = e.target.closest('.cart-row');
        if (row) setQty(row.dataset.key, e.target.value);
    });

    box.addEventListener('keydown', (e) => {
        if (!e.target.matches('.qty-input')) return;
        if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); focusSearch(); }
        else if (e.key === 'Escape') { e.preventDefault(); renderCart(); focusSearch(); }
    });

    box.addEventListener('focusin', (e) => { if (e.target.matches('.qty-input')) e.target.select(); });
}

// ── Sesión: una venta a medias sobrevive a recargar la página ─

// No se guarda nada hasta haber restaurado la sesión anterior: el primer renderCart()
// ocurre con el inventario aún vacío y, si guardara, borraría la venta pendiente.
let sessionReady = false;
export function enableSessionSaving() { sessionReady = true; }

export function saveSession() {
    if (!sessionReady) return;
    try {
        localStorage.setItem(SESSION_KEY, JSON.stringify({
            cart, discount: discountState, webOrder: webOrderState.order
        }));
    } catch (e) { logger.warn('No se pudo guardar la venta en curso: ' + e.message); }
}

/** Se llama DESPUÉS de cargar el inventario, para validar cada línea contra productos reales. */
export function restoreSession() {
    try {
        const raw = localStorage.getItem(SESSION_KEY);
        if (!raw) return false;
        const s = JSON.parse(raw);
        cart.length = 0;
        if (Array.isArray(s.cart)) {
            cart.push(...s.cart
                .filter(l => l && l.productId && Number(l.qty) >= 1)
                .map(l => ({ productId: l.productId, codeId: l.codeId ?? null, qty: Math.floor(Number(l.qty)) })));
        }
        if (s.discount && ['amount', 'percent'].includes(s.discount.mode)) {
            discountState.mode = s.discount.mode;
            discountState.value = Math.max(0, Number(s.discount.value) || 0);
        }
        const w = s.webOrder;
        webOrderState.order = w && w.id && w.order_number
            ? { id: String(w.id), order_number: String(w.order_number), customer_name: String(w.customer_name || ''),
                subtotal: Number(w.subtotal) || 0, total: Number(w.total) || 0 }
            : null;
        pruneCart();
        if (cart.length === 0) webOrderState.order = null;
        return cart.length > 0;
    } catch (e) {
        logger.warn('Venta guardada ilegible, se ignora: ' + e.message);
        try { localStorage.removeItem(SESSION_KEY); } catch { /* sin acceso a storage */ }
        return false;
    }
}

export function clearSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch { /* sin acceso a storage */ }
}
