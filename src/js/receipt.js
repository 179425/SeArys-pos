// ============================================
// RECEIPT.JS - Recibo de venta (pantalla e impresión 80 mm)
// ============================================
import { $, escapeHtml, openModal, closeModal, dateTimeFmt, formatTicket, logger } from './utils.js';
import { BUSINESS, PAYMENT_METHODS } from './config.js';
import { money, formatInt } from './presentations.js';

const AUTOPRINT_KEY = 'searys_pos_autoprint';
let current = null;

/** Líneas de pago: cada medio con lo que realmente cobró, y el cambio si lo hubo. */
function paymentRows(sale, row) {
    const pays = Array.isArray(sale.payments) ? sale.payments : [];
    const change = Number(sale.change_given) || 0;

    if (pays.length === 0) {   // ventas guardadas antes del pago mixto
        return row('Pago', escapeHtml(PAYMENT_METHODS[sale.payment_method] || sale.payment_method))
            + (sale.payment_method === 'efectivo' ? row('Recibido', money(sale.amount_received)) + row('Cambio', money(change)) : '');
    }

    const lines = pays.map(p => row(escapeHtml(PAYMENT_METHODS[p.method] || p.method), money(p.amount))).join('');
    const cash = pays.find(p => p.method === 'efectivo');
    if (!cash) return lines;
    return lines + row('Efectivo recibido', money(Number(cash.amount) + change)) + row('Cambio', money(change));
}

/** HTML del recibo a partir de una fila de `sales` (sirve para venta nueva y reimpresión). */
export function receiptHtml(sale) {
    const items = Array.isArray(sale.items) ? sale.items : [];
    const voided = sale.status === 'voided';
    const row = (label, value, cls = '') => `<div class="rc-row ${cls}"><span>${label}</span><span>${value}</span></div>`;

    const lines = items.map(it => {
        const qty = Number(it.qty) || 0;
        const detail = `${formatInt(qty)} × ${money(it.unit_price)}${it.units > 1 ? ' · ' + escapeHtml(it.label) : ''}`;
        return `
            <div class="rc-item">
                <div class="rc-item-name">${escapeHtml(it.name)}</div>
                <div class="rc-row"><span>${detail}</span><span>${money(it.line_total)}</span></div>
            </div>`;
    }).join('');

    const head = [BUSINESS.nit, BUSINESS.address, BUSINESS.phone].filter(Boolean).map(escapeHtml).join('<br>');

    return `
        <div class="rc">
            <div class="rc-head">
                <strong>${escapeHtml(BUSINESS.name)}</strong>
                ${head ? `<div>${head}</div>` : ''}
            </div>
            <div class="rc-sep"></div>
            ${row('Ticket N.º ' + formatTicket(sale.sale_number), dateTimeFmt.format(new Date(sale.created_at)))}
            ${voided ? '<div class="rc-void">*** VENTA ANULADA ***</div>' : ''}
            <div class="rc-sep"></div>
            ${lines}
            <div class="rc-sep"></div>
            ${row('Unidades', formatInt(sale.total_items))}
            ${Number(sale.discount) > 0 ? row('Subtotal', money(sale.subtotal)) + row('Descuento', '-' + money(sale.discount)) : ''}
            ${row('TOTAL', money(sale.total_amount), 'rc-total')}
            ${Number(sale.total_iva) > 0 ? row('IVA incluido', money(sale.total_iva), 'rc-small') : ''}
            <div class="rc-sep"></div>
            ${paymentRows(sale, row)}
            <div class="rc-sep"></div>
            <div class="rc-foot">${escapeHtml(BUSINESS.footer)}</div>
        </div>`;
}

/** Abre el recibo. `justSold` muestra el cambio grande para el cajero. */
export function showReceipt(sale, { justSold = false } = {}) {
    current = sale;
    $('receiptTitle').textContent = justSold ? 'Venta registrada' : `Ticket N.º ${formatTicket(sale.sale_number)}`;
    $('receiptPreview').innerHTML = receiptHtml(sale);

    const banner = $('receiptBanner');
    const hasCash = sale.payment_method === 'efectivo' || (sale.payments || []).some(p => p.method === 'efectivo');
    const showChange = justSold && hasCash;
    banner.hidden = !justSold;
    if (justSold) {
        banner.innerHTML = showChange
            ? `<span>Cambio a entregar</span><strong>${money(sale.change_given)}</strong>`
            : `<span>Total cobrado</span><strong>${money(sale.total_amount)}</strong>`;
    }

    $('receiptNewSale').textContent = justSold ? 'Nueva venta' : 'Cerrar';
    $('autoPrint').checked = isAutoPrint();
    openModal('receiptModal');
    setTimeout(() => $('receiptNewSale')?.focus(), 50);

    if (justSold && isAutoPrint()) printReceipt();
}

export function printReceipt() {
    if (!current) return;
    const area = $('printArea');
    area.innerHTML = receiptHtml(current);
    try { window.print(); }
    catch (e) { logger.error('No se pudo imprimir: ' + e.message); }
}

export const isAutoPrint = () => { try { return localStorage.getItem(AUTOPRINT_KEY) === '1'; } catch { return false; } };

export function initReceipt(afterClose) {
    $('receiptPrintBtn').addEventListener('click', printReceipt);
    $('receiptNewSale').addEventListener('click', () => { closeReceipt(); afterClose?.(); });
    $('receiptClose').addEventListener('click', () => { closeReceipt(); afterClose?.(); });
    $('autoPrint').addEventListener('change', (e) => {
        try { localStorage.setItem(AUTOPRINT_KEY, e.target.checked ? '1' : '0'); } catch { /* sin storage */ }
    });
    // el área de impresión solo existe mientras se imprime
    window.addEventListener('afterprint', () => { $('printArea').innerHTML = ''; });
}

export function closeReceipt() { closeModal('receiptModal'); }
