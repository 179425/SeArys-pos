import { describe, it, expect } from 'vitest';
import {
    orderLines, orderDelivery, ageLabel, isReservationExpired, whatsappNumber, customerWhatsAppUrl,
    checkOrderLines, cartFromOrder, orderRef, orderErrorCode
} from '../src/js/webOrdersLogic.js';

const NOW = new Date('2026-12-01T15:00:00Z').getTime();
const order = (extra = {}) => ({
    id: 'o1', order_number: 'V-ABC123', status: 'pending', subtotal: 8000, total: 10000,
    customer_name: 'Ana María Pérez', customer_phone: '3001234567', customer_address: 'Calle 1 # 2-3',
    created_at: new Date(NOW - 5 * 60000).toISOString(),
    items: [
        { product_id: 1, quantity: 2, name: 'Jabón', price: 2000 },
        { product_id: 2, quantity: 1, name: 'Arroz', price: 4000 }
    ],
    ...extra
});
const inventory = {
    '1': { id: 1, name: 'Jabón', sale_price: 2000, quantity: 10 },
    '2': { id: 2, name: 'Arroz', sale_price: 4500, quantity: 0 }
};
const getProduct = (id) => inventory[String(id)];

describe('pedido web → datos para el POS', () => {
    it('lee las líneas (también pedidos antiguos sin precio)', () => {
        expect(orderLines(order())).toHaveLength(2);
        const viejo = orderLines({ items: [{ product_id: 7, quantity: 3, name: 'X' }] });
        expect(viejo[0]).toMatchObject({ productId: '7', qty: 3, price: null });
        expect(orderLines({ items: null })).toEqual([]);
    });
    it('el domicilio es total − subtotal y nunca negativo', () => {
        expect(orderDelivery(order())).toBe(2000);
        expect(orderDelivery(order({ total: 5000 }))).toBe(0);
    });
    it('marca qué cambió desde que el cliente pidió: stock, precio o producto borrado', () => {
        const r = checkOrderLines(order({ items: [
            ...order().items, { product_id: 99, quantity: 1, name: 'Borrado', price: 100 }
        ] }), getProduct);
        expect(r[0].issues).toEqual([]);
        expect(r[1].issues).toEqual(['stock', 'price']);   // sin stock y subió de 4000 a 4500
        expect(r[2].issues).toEqual(['missing']);
    });
    it('arma el carrito en unidades, junta repetidos y avisa de lo que ya no existe', () => {
        const { lines, missing } = cartFromOrder(order({ items: [
            { product_id: 1, quantity: 2, name: 'Jabón', price: 2000 },
            { product_id: 1, quantity: 1, name: 'Jabón', price: 2000 },
            { product_id: 99, quantity: 1, name: 'Borrado', price: 1 }
        ] }), getProduct);
        expect(lines).toEqual([{ productId: '1', codeId: null, qty: 3 }]);
        expect(missing).toEqual(['Borrado']);
    });
    it('guarda solo lo necesario como referencia de la venta en curso', () => {
        expect(orderRef(order())).toEqual({ id: 'o1', order_number: 'V-ABC123', customer_name: 'Ana María Pérez', subtotal: 8000, total: 10000 });
    });
});

describe('tiempo y reserva', () => {
    it('describe la antigüedad', () => {
        expect(ageLabel(order({ created_at: new Date(NOW - 20000).toISOString() }), NOW)).toBe('ahora mismo');
        expect(ageLabel(order(), NOW)).toBe('hace 5 min');
        expect(ageLabel(order({ created_at: new Date(NOW - 3 * 3600000).toISOString() }), NOW)).toBe('hace 3 h');
        expect(ageLabel(order({ created_at: new Date(NOW - 49 * 3600000).toISOString() }), NOW)).toBe('hace 2 días');
    });
    it('a las 24 h el pedido pendiente deja de apartar stock (igual que el SQL)', () => {
        expect(isReservationExpired(order(), NOW)).toBe(false);
        expect(isReservationExpired(order({ created_at: new Date(NOW - 25 * 3600000).toISOString() }), NOW)).toBe(true);
        expect(isReservationExpired(order({ status: 'completed', created_at: new Date(NOW - 99 * 3600000).toISOString() }), NOW)).toBe(false);
    });
});

describe('escribirle al cliente', () => {
    it('acepta celulares de 10 dígitos o con 57 y rechaza lo demás', () => {
        expect(whatsappNumber('300 123 4567')).toBe('573001234567');
        expect(whatsappNumber('+57 300 123 4567')).toBe('573001234567');
        expect(whatsappNumber('6011234567')).toBeNull();
        expect(whatsappNumber('')).toBeNull();
    });
    it('el enlace lleva el número de pedido, el total y el primer nombre', () => {
        const url = customerWhatsAppUrl(order(), '$10.000');
        expect(url.startsWith('https://wa.me/573001234567?text=')).toBe(true);
        const texto = decodeURIComponent(url.split('text=')[1]);
        expect(texto).toContain('Hola Ana,');
        expect(texto).toContain('V-ABC123');
        expect(texto).toContain('$10.000');
    });
    it('sin celular válido no hay enlace', () => {
        expect(customerWhatsAppUrl(order({ customer_phone: null }), '$1')).toBeNull();
    });
});

describe('errores del servidor', () => {
    it('reconoce pedido ya atendido o inexistente', () => {
        expect(orderErrorCode('ORDER_NOT_PENDING')).toBe('ORDER_NOT_PENDING');
        expect(orderErrorCode('error: ORDER_NOT_FOUND')).toBe('ORDER_NOT_FOUND');
        expect(orderErrorCode('INSUFFICIENT_STOCK: Jabón')).toBeNull();
    });
});
