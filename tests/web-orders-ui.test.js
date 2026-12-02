// @vitest-environment jsdom
// Prueba de punta a punta (sin navegador): pantalla de pedidos web → cobrar → cobro normal.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const db = { orders: [], products: [], rpcCalls: [], rpcResult: null, updates: [] };

vi.mock('@supabase/supabase-js', () => ({
    createClient: () => ({
        from: (table) => {
            const q = { table, filters: {}, _update: null };
            const run = () => {
                if (table === 'pending_orders') {
                    if (q._update) { db.updates.push(q._update); return { data: [{ ...db.orders[0], ...q._update }], error: null }; }
                    return { data: db.orders.filter(o => o.status === (q.filters.status ?? o.status)), error: null, count: db.orders.length };
                }
                if (table === 'products') return { data: db.products, error: null };
                return { data: [], error: null };
            };
            const chain = new Proxy(q, {
                get(t, k) {
                    if (k === 'then') return (res) => res(run());
                    if (k === 'eq') return (c, v) => { q.filters[c] = v; return chain; };
                    if (k === 'update') return (u) => { q._update = u; return chain; };
                    if (k === 'maybeSingle') return () => Promise.resolve({ data: db.orders[0] ?? null, error: null });
                    return () => chain;     // select, order, limit, in, range...
                }
            });
            return chain;
        },
        rpc: (name, params) => { db.rpcCalls.push({ name, params }); return Promise.resolve(db.rpcResult()); },
        channel: () => ({ on() { return this; }, subscribe() { return this; } })
    })
}));

const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8')
    .replace(/<script type="module"[^>]*><\/script>/, '');

let M;
beforeAll(async () => {
    document.body.innerHTML = html.match(/<body>([\s\S]*)<\/body>/)[1];
    Element.prototype.scrollIntoView = () => {};   // jsdom no lo trae
    globalThis.confirm = () => true;
    globalThis.prompt = () => 'sin stock';
    M = {
        products: await import('../src/js/products.js'),
        cart: await import('../src/js/cart.js'),
        web: await import('../src/js/webOrders.js'),
        checkout: await import('../src/js/checkout.js')
    };
    M.cart.initCartEvents(() => {});
    M.checkout.initCheckout();
});

beforeEach(async () => {
    db.products = [
        { id: 1, name: 'Jabón', barcode: '7701', internal_code: 1, sale_price: 2000, quantity: 10 },
        { id: 2, name: 'Arroz', barcode: '7702', internal_code: 2, sale_price: 4500, quantity: 0 }
    ];
    db.orders = [{
        id: 'o1', order_number: 'V-ABC123', status: 'pending', subtotal: 8000, total: 10000,
        customer_name: 'Ana Pérez', customer_phone: '3001234567', customer_address: 'Calle 1 # 2-3', notes: 'Timbre dañado',
        created_at: new Date().toISOString(), confirmed_at: null,
        items: [{ product_id: 1, quantity: 2, name: 'Jabón', price: 2000 }, { product_id: 2, quantity: 1, name: 'Arroz', price: 4000 }]
    }];
    db.rpcCalls = []; db.updates = [];
    db.rpcResult = () => ({ data: { id: 's1', sale_number: 1, items: [{ product_id: '1', name: 'Jabón', qty: 2, units: 2, unit_price: 2000, line_total: 4000, label: 'Unidad', stock_units: 2 }], total_amount: 4000, subtotal: 4000, discount: 0, total_iva: 0, total_items: 2, payment_method: 'efectivo', amount_received: 4000, change_given: 0, payments: [{ method: 'efectivo', amount: 4000 }], status: 'completed', created_at: new Date().toISOString() }, error: null });
    await M.products.cargarInventario();
    M.cart.clearCart();
    M.web.initWebOrders({ onOpenSale: vi.fn() });
});

describe('pantalla de pedidos web', () => {
    it('muestra el pedido con cliente, productos y lo que cambió', async () => {
        await M.web.cargarPedidosWeb();
        const card = document.querySelector('.wo');
        expect(card).not.toBeNull();
        const t = card.textContent;
        expect(t).toContain('V-ABC123');
        expect(t).toContain('Ana Pérez');
        expect(t).toContain('Timbre dañado');
        expect(t).toContain('Por confirmar');
        expect(t).toContain('Stock: 0');            // el arroz se agotó
        expect(t).toContain('Precio hoy');          // y subió de precio
        expect(t).toContain('Domicilio');           // total 10.000 − subtotal 8.000
        expect(card.querySelector('a[href^="https://wa.me/573001234567"]')).not.toBeNull();
    });

    it('"Cobrar" carga el pedido en la venta y muestra el aviso con el domicilio', async () => {
        await M.web.cargarPedidosWeb();
        document.querySelector('[data-act="charge"]').click();
        expect(M.cart.webOrderState.order.order_number).toBe('V-ABC123');
        expect(document.querySelectorAll('#cartList .cart-row')).toHaveLength(2);
        const banner = document.getElementById('webOrderBanner');
        expect(banner.hidden).toBe(false);
        expect(banner.textContent).toContain('V-ABC123');
        expect(banner.textContent).toContain('domicilio');
    });

    it('al registrar el cobro llama a pos_complete_web_order con el id del pedido y limpia la venta', async () => {
        await M.web.cargarPedidosWeb();
        document.querySelector('[data-act="charge"]').click();
        M.checkout.openCheckout();
        expect(document.getElementById('checkoutTitle').textContent).toContain('V-ABC123');
        await M.checkout.confirmSale();
        const call = db.rpcCalls.find(c => c.name === 'pos_complete_web_order');
        expect(call).toBeTruthy();
        expect(call.params.p_order_id).toBe('o1');
        expect(call.params.p_items.map(i => String(i.product_id))).toEqual(['1', '2']);
        expect(db.rpcCalls.some(c => c.name === 'pos_complete_sale')).toBe(false);
        expect(M.cart.webOrderState.order).toBeNull();
        expect(document.getElementById('webOrderBanner').hidden).toBe(true);
    });

    it('una venta normal sigue usando pos_complete_sale', async () => {
        M.cart.addToCart(M.products.getProduct('1'), { codeId: null, price: 2000, units: 1, label: 'Unidad' }, 1);
        M.checkout.openCheckout();
        await M.checkout.confirmSale();
        expect(db.rpcCalls.map(c => c.name)).toEqual(['pos_complete_sale']);
    });

    it('si el pedido ya lo cobró otro puesto, avisa y suelta la venta', async () => {
        await M.web.cargarPedidosWeb();
        document.querySelector('[data-act="charge"]').click();
        db.rpcResult = () => ({ data: null, error: { message: 'ORDER_NOT_PENDING' } });
        M.checkout.openCheckout();
        await M.checkout.confirmSale();
        expect(M.cart.webOrderState.order).toBeNull();
        expect(document.querySelectorAll('#cartList .cart-row')).toHaveLength(0);
        expect(document.getElementById('msgBox').textContent).toContain('ya fue cobrado o cancelado');
    });

    it('"Cancelar pedido" lo marca cancelado con el motivo', async () => {
        await M.web.cargarPedidosWeb();
        document.querySelector('[data-act="cancel"]').click();
        await new Promise(r => setTimeout(r, 0));
        expect(db.updates[0]).toMatchObject({ status: 'cancelled', cancel_reason: 'sin stock' });
    });

    it('"Marcar confirmado" guarda la fecha de confirmación', async () => {
        await M.web.cargarPedidosWeb();
        document.querySelector('[data-act="confirm"]').click();
        await new Promise(r => setTimeout(r, 0));
        expect(db.updates[0].confirmed_at).toBeTruthy();
    });

    it('sin pedidos muestra el estado vacío', async () => {
        db.orders = [];
        await M.web.cargarPedidosWeb();
        expect(document.getElementById('webOrdersList').textContent).toContain('No hay pedidos pendientes');
    });
});
