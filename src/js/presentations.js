// ============================================
// PRESENTATIONS.JS - Venta por presentaciones (sin DOM, sin estado)
// ============================================
// Misma lógica que la recepción:
//   · products.barcode            → código de la UNIDAD
//   · product_codes (caja, display, paquete, otro) → presentaciones con
//     `units` (unidades que contiene) y `price` opcional
//   · Presentación sin precio propio → se vende a: unidades × precio de la unidad
//   · El stock (products.quantity) siempre está en UNIDADES
// El servidor (complete_sale) repite estos cálculos con los datos de la base:
// aquí solo se calcula lo que el cajero ve en pantalla.

const num = (v) => Number(v) || 0;

export const KIND_LABELS = {
    unidad: 'Unidad', caja: 'Caja', display: 'Display', paquete: 'Paquete', otro: 'Otro'
};

/** Minúsculas y sin tildes, para buscar sin importar cómo se escriba. */
export const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Código interno con ceros a la izquierda: 12 → "00012". */
export const formatInternalCode = (n) =>
    n === null || n === undefined || n === '' ? '' : String(n).padStart(5, '0');

/** Etiqueta corta de una presentación: "Unidad", "Caja ×12". */
export function presentationLabel(kind, units) {
    const base = KIND_LABELS[kind] || kind || 'Unidad';
    return num(units) > 1 ? `${base} ×${num(units)}` : base;
}

/** Todas las formas de vender un producto: la unidad primero y luego sus presentaciones.
 *  `codeId` es null para la unidad. `price` es el precio de UNA presentación. */
export function presentationsOf(product) {
    const unitPrice = num(product.sale_price);
    const list = [{
        codeId: null,
        kind: 'unidad',
        units: 1,
        code: product.barcode || '',
        price: unitPrice,
        explicitPrice: true,
        label: 'Unidad'
    }];

    for (const c of product.codes || []) {
        const units = Math.max(1, Math.floor(num(c.units)) || 1);
        const explicit = num(c.price) > 0;
        list.push({
            codeId: String(c.id),
            kind: c.kind || 'otro',
            units,
            code: c.code,
            price: explicit ? num(c.price) : units * unitPrice,
            explicitPrice: explicit,
            label: presentationLabel(c.kind, units)
        });
    }
    return list;
}

/** Precio por unidad dentro de una presentación (para mostrar el ahorro). */
export const pricePerUnit = (pres) => (pres.units > 0 ? pres.price / pres.units : pres.price);

/** Índice de códigos exactos para el lector de barras: de unidad, de caja/display… e interno.
 *  Si un código se repitiera entre productos, gana el primero. */
export function buildCodeIndex(products) {
    const codes = new Map();
    const internal = new Map();
    const put = (key, entry) => { if (key && !codes.has(key)) codes.set(key, entry); };

    for (const p of products) {
        if (p.barcode) put(norm(p.barcode).trim(), { product: p, codeId: null });
        for (const c of p.codes || []) put(norm(c.code).trim(), { product: p, codeId: String(c.id) });
        if (p.internal_code != null && !internal.has(Number(p.internal_code))) {
            internal.set(Number(p.internal_code), p);
        }
    }
    return { codes, internal };
}

/** Busca un código exacto. Devuelve { product, presentation } o null. */
export function lookupCode(index, raw) {
    const code = String(raw ?? '').trim();
    if (!code) return null;

    const hit = index.codes.get(norm(code));
    if (hit) {
        const presentation = presentationsOf(hit.product).find(p => p.codeId === hit.codeId);
        if (presentation) return { product: hit.product, presentation };
    }
    if (/^\d+$/.test(code)) {
        const product = index.internal.get(Number(code));
        if (product) return { product, presentation: presentationsOf(product)[0] };
    }
    return null;
}

/** Atajo del lector: "5*7701234" = 5 del código 7701234. */
export function parseQuantityPrefix(raw) {
    const m = String(raw ?? '').trim().match(/^(\d{1,4})\s*[*xX]\s*(.+)$/);
    return m ? { qty: Math.max(1, Number(m[1])), code: m[2].trim() } : { qty: 1, code: String(raw ?? '').trim() };
}

// ── Líneas del carrito ───────────────────────────────────────

export const lineKey = (productId, codeId) => `${productId}:${codeId ?? 'u'}`;

/** Convierte una línea guardada ({productId, codeId, qty}) en lo que se muestra y cobra.
 *  Los precios salen siempre del producto actual: si cambian, la línea se actualiza sola. */
export function resolveLine(product, codeId, qty) {
    const pres = presentationsOf(product).find(p => p.codeId === (codeId == null ? null : String(codeId)));
    if (!pres) return null;
    const q = num(qty);
    return {
        key: lineKey(product.id, pres.codeId),
        product,
        pres,
        qty: q,
        unitPrice: pres.price,
        total: q * pres.price,
        stockUnits: q * pres.units
    };
}

/** Unidades físicas que la venta saca de cada producto (sumando todas sus líneas). */
export function stockNeeds(lines) {
    const needs = new Map();
    for (const l of lines) needs.set(l.product.id, (needs.get(l.product.id) || 0) + l.stockUnits);
    return needs;
}

/** Productos cuyo stock no alcanza para la venta. */
export function stockIssues(lines) {
    const issues = [];
    for (const [productId, needed] of stockNeeds(lines)) {
        const product = lines.find(l => l.product.id === productId).product;
        const available = num(product.quantity);
        if (needed > available) issues.push({ productId, name: product.name, needed, available });
    }
    return issues;
}

/** Valor del descuento en pesos. `mode`: 'amount' ($) o 'percent' (%). Nunca pasa del subtotal. */
export function discountAmount(subtotal, mode, value) {
    const v = Math.max(0, num(value));
    const raw = mode === 'percent' ? subtotal * Math.min(v, 100) / 100 : v;
    return Math.min(Math.round(raw), Math.round(subtotal));
}

export function cartTotals(lines, discount = 0) {
    const subtotal = lines.reduce((a, l) => a + l.total, 0);
    const units    = lines.reduce((a, l) => a + l.stockUnits, 0);
    const disc     = Math.min(Math.max(0, num(discount)), subtotal);
    return { subtotal, units, discount: disc, total: subtotal - disc };
}

/** Atajos de efectivo: el pago exacto y el siguiente "redondo" por cada billete.
 *  Para totales chicos también ofrece el redondeo a 1.000 y 2.000. */
export function quickCashOptions(total) {
    const exact = Math.round(total);
    const steps = exact < 10000 ? [1000, 2000, 5000, 10000, 20000, 50000] : [5000, 10000, 20000, 50000, 100000];
    const opts = new Set([exact]);
    for (const step of steps) opts.add(Math.ceil(exact / step) * step);
    return [...opts].sort((a, b) => a - b).slice(0, 5);
}

/** Evalúa un pago, simple o mixto. `entries` = [{ method, amount }] con lo que ENTREGA el cliente.
 *  Reglas (las mismas del servidor):
 *   · tarjeta y transferencia no pueden pasar del total: no generan cambio
 *   · el cambio sale solo del efectivo
 *  Devuelve { ok, reason, paid, remaining, change, excess, payments } donde `payments` es lo
 *  que realmente cobró cada medio (el efectivo ya sin el cambio) y suma el total. */
export function evaluatePayments(total, entries) {
    total = Math.round(num(total));
    const sum = (m) => entries.filter(e => e.method === m).reduce((a, e) => a + Math.max(0, num(e.amount)), 0);
    const cash = sum('efectivo'), card = sum('tarjeta'), transfer = sum('transferencia');
    const noncash = card + transfer;
    const paid = cash + noncash;
    const base = { paid, remaining: 0, change: 0, excess: 0, payments: [] };

    if (noncash > total) return { ...base, ok: false, reason: 'NONCASH_EXCEEDS_TOTAL', excess: noncash - total };
    if (paid < total)    return { ...base, ok: false, reason: 'SHORT', remaining: total - paid };

    const change = paid - total;
    const cashNet = cash - change;
    const payments = [
        { method: 'efectivo', amount: cashNet },
        { method: 'tarjeta', amount: card },
        { method: 'transferencia', amount: transfer }
    ].filter(p => p.amount > 0);
    return { ...base, ok: true, change, payments };
}

/** Formato de pesos con punto de miles, siempre igual en todos los navegadores. */
export function formatInt(n) {
    const v = Math.round(num(n));
    return (v < 0 ? '-' : '') + String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}
export const money = (n) => '$' + formatInt(n);
