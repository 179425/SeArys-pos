// ============================================
// HISTORY.JS - Ventas del día, resumen por forma de pago, reimpresión y anulación
// ============================================
import { $, escapeHtml, logger, notify, requireOnline, dayRangeISO, todayLocalISO, timeFmt, formatTicket } from './utils.js';
import { sb, SALES_PAGE_SIZE, PAYMENT_METHODS } from './config.js';
import { money, formatInt } from './presentations.js';
import { applyStockDelta, refreshStock } from './products.js';
import { showReceipt } from './receipt.js';
import { renderCart } from './cart.js';

const state = { page: 1, seq: 0, loading: false, sales: new Map(), open: new Set() };
const PAGE = 1000;

function range() {
    const date = $('filterDate')?.value || todayLocalISO();
    return dayRangeISO(date);
}

// ── Resumen del día ──────────────────────────────────────────

async function loadSummary(seq) {
    const { start, end } = range();
    const rows = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await sb.from('pos_sales')
            .select('total_amount, payment_method, payments, status, total_items')
            .gte('created_at', start).lt('created_at', end)
            .order('created_at').range(from, from + PAGE - 1);
        if (error) throw error;
        rows.push(...data);
        if (data.length < PAGE) break;
    }
    if (seq !== state.seq) return;

    const ok = rows.filter(r => r.status === 'completed');
    // Cada venta aporta a cada medio lo que realmente cobró (un pago mixto se reparte).
    // Las ventas anteriores al pago mixto no traen desglose: cuentan completas en su medio.
    const by = (m) => ok.reduce((acc, r) => {
        const pays = Array.isArray(r.payments) ? r.payments : [];
        if (pays.length === 0) return acc + (r.payment_method === m ? Number(r.total_amount) : 0);
        return acc + pays.filter(p => p.method === m).reduce((a, p) => a + Number(p.amount), 0);
    }, 0);
    const total = ok.reduce((a, r) => a + Number(r.total_amount), 0);

    $('histSummary').innerHTML = `
        <div class="stat stat-main"><span>Vendido</span><strong>${money(total)}</strong><small>${formatInt(ok.length)} ${ok.length === 1 ? 'venta' : 'ventas'}</small></div>
        ${Object.entries(PAYMENT_METHODS).filter(([k]) => k !== 'mixto').map(([k, label]) =>
            `<div class="stat"><span>${label}</span><strong>${money(by(k))}</strong></div>`).join('')}
        <div class="stat"><span>Anuladas</span><strong>${formatInt(rows.length - ok.length)}</strong></div>`;
}

// ── Lista ────────────────────────────────────────────────────

function saleHtml(s) {
    const voided = s.status === 'voided';
    const open = state.open.has(s.id);
    const items = Array.isArray(s.items) ? s.items : [];

    const detail = open ? `
        <div class="sale-detail">
            <div class="sale-items">
                ${items.map(it => `
                    <div class="sale-item">
                        <span class="si-name">${escapeHtml(it.name)}${it.units > 1 ? ` <span class="chip chip-pack">${escapeHtml(it.label)}</span>` : ''}</span>
                        <span class="si-qty">${formatInt(it.qty)} × ${money(it.unit_price)}</span>
                        <span class="si-total">${money(it.line_total)}</span>
                    </div>`).join('')}
            </div>
            ${Array.isArray(s.payments) && s.payments.length > 1
                ? `<div class="sale-note">Pago: ${s.payments.map(p => `${escapeHtml(PAYMENT_METHODS[p.method] || p.method)} ${money(p.amount)}`).join(' · ')}</div>` : ''}
            ${Number(s.discount) > 0 ? `<div class="sale-note">Descuento: -${money(s.discount)}</div>` : ''}
            ${voided ? `<div class="sale-note warn">Anulada${s.void_reason ? ': ' + escapeHtml(s.void_reason) : ''}</div>` : ''}
            <div class="sale-actions">
                <button type="button" class="btn-secondary" data-act="reprint"><svg class="i"><use href="#i-printer"/></svg> Reimprimir</button>
                ${voided ? '' : `<button type="button" class="btn-danger" data-act="void">Anular venta</button>`}
            </div>
        </div>` : '';

    return `
        <div class="sale${open ? ' open' : ''}${voided ? ' voided' : ''}" data-id="${escapeHtml(s.id)}">
            <button type="button" class="sale-main" data-act="toggle" aria-expanded="${open}">
                <span class="sale-no">N.º ${formatTicket(s.sale_number)}</span>
                <span class="sale-time">${timeFmt.format(new Date(s.created_at))}</span>
                <span class="chip">${escapeHtml(PAYMENT_METHODS[s.payment_method] || s.payment_method)}</span>
                <span class="sale-units">${formatInt(s.total_items)} un.</span>
                ${voided ? '<span class="chip chip-warn">Anulada</span>' : '<span></span>'}
                <span class="sale-total">${money(s.total_amount)}</span>
                <svg class="i sale-arrow"><use href="#i-chevron"/></svg>
            </button>
            ${detail}
        </div>`;
}

export async function cargarVentas(reset = true) {
    const list = $('salesList');
    if (!list) return;
    if (!reset && state.loading) return;

    const seq = ++state.seq;
    state.loading = true;

    if (reset) {
        state.page = 1;
        state.sales.clear();
        state.open.clear();
        list.innerHTML = '<div class="h-loading">Cargando…</div>';
    }

    try {
        const { start, end } = range();
        const offset = (state.page - 1) * SALES_PAGE_SIZE;
        const { data, error } = await sb.from('pos_sales').select('*')
            .gte('created_at', start).lt('created_at', end)
            .order('created_at', { ascending: false })
            .range(offset, offset + SALES_PAGE_SIZE - 1);
        if (seq !== state.seq) return;       // llegó una petición más nueva
        if (error) throw error;

        data.forEach(s => state.sales.set(s.id, s));
        if (reset) loadSummary(seq).catch(e => logger.warn('Resumen del día: ' + e.message));
        paint(data.length === SALES_PAGE_SIZE);
    } catch (e) {
        if (seq !== state.seq) return;
        logger.error('Error cargando ventas: ' + e.message);
        if (reset) {
            list.innerHTML = `<div class="h-empty"><div class="empty-icon"><svg class="i"><use href="#i-x"/></svg></div><strong>No se pudieron cargar las ventas</strong><span>Revisa la conexión e inténtalo de nuevo</span></div>`;
        } else state.page--;
    } finally {
        if (seq === state.seq) state.loading = false;
    }
}

function paint(hasMore) {
    const list = $('salesList');
    const sales = [...state.sales.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    if (sales.length === 0) {
        list.innerHTML = `<div class="h-empty"><div class="empty-icon"><svg class="i"><use href="#i-inbox"/></svg></div><strong>Sin ventas</strong><span>No hay ventas registradas en esta fecha</span></div>`;
        return;
    }
    list.innerHTML = sales.map(saleHtml).join('') +
        (hasMore ? '<button type="button" class="h-load-more" data-act="more">Cargar más</button>' : '');
}

// ── Acciones ─────────────────────────────────────────────────

async function voidSale(id) {
    const sale = state.sales.get(id);
    if (!sale || sale.status === 'voided') return;
    if (!requireOnline()) return;

    if (!confirm(`¿Anular el ticket N.º ${formatTicket(sale.sale_number)} por ${money(sale.total_amount)}?\n\nSe devolverán ${formatInt(sale.total_items)} unidades al inventario. No se puede deshacer.`)) return;
    const reason = prompt('Motivo de la anulación (opcional):');
    if (reason === null) return;

    try {
        const { error } = await sb.rpc('pos_void_sale', { p_sale_id: id, p_reason: reason });
        if (error) throw error;
        if (!(await refreshStock(sale.items.map(i => i.product_id)))) applyStockDelta(sale.items, +1);
        notify('Venta anulada y stock devuelto');
        renderCart();
        await cargarVentas(true);
    } catch (e) {
        const msg = e?.message || String(e);
        logger.error('Error anulando: ' + msg);
        notify(msg.includes('ALREADY_VOIDED') ? 'Esta venta ya estaba anulada' : 'No se pudo anular: ' + msg, 'error');
        if (msg.includes('ALREADY_VOIDED')) cargarVentas(true);
    }
}

export function initHistory() {
    const date = $('filterDate');
    if (date) { date.value = todayLocalISO(); date.addEventListener('change', () => cargarVentas(true)); }
    $('histRefresh')?.addEventListener('click', () => cargarVentas(true));

    $('salesList')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        if (btn.dataset.act === 'more') { state.page++; cargarVentas(false); return; }

        const card = btn.closest('.sale');
        const id = card?.dataset.id;
        if (!id) return;

        if (btn.dataset.act === 'toggle') {
            state.open.has(id) ? state.open.delete(id) : state.open.add(id);
            card.outerHTML = saleHtml(state.sales.get(id));
        } else if (btn.dataset.act === 'reprint') {
            showReceipt(state.sales.get(id));
        } else if (btn.dataset.act === 'void') {
            voidSale(id);
        }
    });
}
