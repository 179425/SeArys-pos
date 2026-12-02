// ============================================
// WEBORDERSLOGIC.JS - Pedidos de la tienda virtual (sin DOM ni base de datos)
// ============================================
// Un pedido web es una fila de pending_orders:
//   { id, order_number, items: [{ product_id, quantity, name, price }], subtotal, total,
//     status: 'pending' | 'completed' | 'cancelled', customer_name, customer_phone,
//     customer_address, notes, confirmed_at, created_at }
// `total` = subtotal + domicilio. Los precios y el stock NO se confían: al cobrar, el servidor
// (pos_complete_web_order) los recalcula con la base. Aquí solo se prepara lo que ve el cajero.

export const RESERVATION_HOURS = 24;   // mismo valor que web_create_order en el SQL

/** Líneas del pedido en un formato uniforme (también lee pedidos antiguos sin precio). */
export function orderLines(order) {
    const items = Array.isArray(order?.items) ? order.items : [];
    return items.map(i => ({
        productId: String(i.product_id ?? i.productId ?? ''),
        name: String(i.name ?? 'Producto'),
        qty: Math.max(1, Math.floor(Number(i.quantity ?? i.qty) || 1)),
        price: i.price === undefined || i.price === null ? null : Number(i.price)
    })).filter(l => l.productId);
}

/** Domicilio incluido en el total del pedido (la venta del POS no lo cobra: va aparte). */
export const orderDelivery = (order) => Math.max(0, Math.round((Number(order?.total) || 0) - (Number(order?.subtotal) || 0)));

/** Minutos desde que llegó el pedido. */
export const orderAgeMinutes = (order, now = Date.now()) =>
    Math.max(0, Math.floor((now - new Date(order?.created_at).getTime()) / 60000));

/** Pasadas RESERVATION_HOURS horas el pedido deja de apartar stock. */
export const isReservationExpired = (order, now = Date.now()) =>
    order?.status === 'pending' && orderAgeMinutes(order, now) >= RESERVATION_HOURS * 60;

/** "hace 5 min", "hace 3 h", "hace 2 días". */
export function ageLabel(order, now = Date.now()) {
    const m = orderAgeMinutes(order, now);
    if (m < 1) return 'ahora mismo';
    if (m < 60) return `hace ${m} min`;
    const h = Math.floor(m / 60);
    if (h < 24) return `hace ${h} h`;
    const d = Math.floor(h / 24);
    return `hace ${d} ${d === 1 ? 'día' : 'días'}`;
}

/** Celular colombiano → número para wa.me (57 + 10 dígitos). Devuelve null si no es válido. */
export function whatsappNumber(phone) {
    const digits = String(phone ?? '').replace(/\D/g, '');
    if (/^3\d{9}$/.test(digits)) return `57${digits}`;
    if (/^573\d{9}$/.test(digits)) return digits;
    return null;
}

/** Enlace para que el negocio le escriba al cliente y confirme el pedido. */
export function customerWhatsAppUrl(order, totalText) {
    const number = whatsappNumber(order?.customer_phone);
    if (!number) return null;
    const first = String(order?.customer_name ?? '').trim().split(/\s+/)[0];
    const text = `Hola${first ? ' ' + first : ''}, te escribimos de SeArys. Recibimos tu pedido ${order.order_number}` +
        `${totalText ? ' por ' + totalText : ''}. ¿Lo confirmamos?`;
    return `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
}

/**
 * Compara cada línea del pedido con el inventario de ESTE momento.
 * Devuelve [{ ...línea, product, issues: ['missing'|'stock'|'price'] }].
 */
export function checkOrderLines(order, getProduct) {
    return orderLines(order).map(line => {
        const product = getProduct(line.productId) || null;
        const issues = [];
        if (!product) issues.push('missing');
        else {
            if ((Number(product.quantity) || 0) < line.qty) issues.push('stock');
            if (line.price !== null && Math.round(Number(product.sale_price) || 0) !== Math.round(line.price)) issues.push('price');
        }
        return { ...line, product, issues };
    });
}

/**
 * Carrito del POS a partir del pedido: una línea por producto, en UNIDADES.
 * Los productos que ya no existen se omiten y se devuelven en `missing`.
 */
export function cartFromOrder(order, getProduct) {
    const lines = [];
    const missing = [];
    for (const l of orderLines(order)) {
        if (!getProduct(l.productId)) { missing.push(l.name); continue; }
        const same = lines.find(x => x.productId === l.productId);
        if (same) same.qty += l.qty;
        else lines.push({ productId: l.productId, codeId: null, qty: l.qty });
    }
    return { lines, missing };
}

/** Resumen guardado junto a la venta en curso. */
export const orderRef = (order) => ({
    id: String(order.id),
    order_number: order.order_number,
    customer_name: order.customer_name || '',
    subtotal: Number(order.subtotal) || 0,
    total: Number(order.total) || 0
});

/** Código de error del servidor que interesa al POS. */
export const orderErrorCode = (msg) => ['ORDER_NOT_PENDING', 'ORDER_NOT_FOUND'].find(c => String(msg).includes(c)) || null;
