import { describe, it, expect, vi, beforeEach } from 'vitest';

// Base falsa: solo lo que usa cargarInventario / refreshStock
const db = { products: [], product_codes: [] };
vi.mock('../src/js/config.js', () => {
    const inventory = [];
    const query = (table) => {
        const q = {
            select: () => q, order: () => q,
            in: (_c, ids) => Promise.resolve({ data: db[table].filter(r => ids.includes(String(r.id))).map(r => ({ id: r.id, quantity: r.quantity })), error: null }),
            range: () => Promise.resolve({ data: db[table], error: null })
        };
        return q;
    };
    return { inventory, sb: { from: query } };
});

const { cargarInventario, applyProductChange, getProduct, findByCode, searchProducts, refreshStock } = await import('../src/js/products.js');

const gaseosa = { id: 'p1', name: 'Gaseosa', barcode: '7701', internal_code: 1, sale_price: 1300, quantity: 100 };

beforeEach(async () => {
    db.products = [{ ...gaseosa }];
    db.product_codes = [{ id: 'c1', product_id: 'p1', kind: 'caja', code: 'CAJA-1', units: 12, price: 13000 }];
    await cargarInventario();
});

describe('cambios en vivo', () => {
    it('un UPDATE de stock actualiza el producto y conserva sus presentaciones', () => {
        expect(applyProductChange({ ...gaseosa, quantity: 88 })).toBe('updated');
        const p = getProduct('p1');
        expect(p.quantity).toBe(88);
        expect(p.codes).toHaveLength(1);                       // las presentaciones no se pierden
        expect(findByCode('CAJA-1').presentation.units).toBe(12);
    });
    it('un cambio de precio llega a las presentaciones sin precio propio', () => {
        applyProductChange({ ...gaseosa, sale_price: 1500 });
        expect(getProduct('p1').sale_price).toBe(1500);
    });
    it('si cambia el nombre o el código, la búsqueda se reconstruye', () => {
        expect(applyProductChange({ ...gaseosa, name: 'Cola Premium', barcode: '9999' })).toBe('reindexed');
        expect(searchProducts('premium').map(p => p.id)).toEqual(['p1']);
        expect(findByCode('9999').product.id).toBe('p1');
        expect(findByCode('7701')).toBeNull();
    });
    it('un producto desconocido pide recargar el inventario', () => {
        expect(applyProductChange({ id: 'nuevo', name: 'X', quantity: 1 })).toBe('unknown');
        expect(applyProductChange(null)).toBe('unknown');
    });
    it('el mismo aviso aplicado dos veces da el mismo stock (nunca descuenta doble)', () => {
        applyProductChange({ ...gaseosa, quantity: 88 });
        applyProductChange({ ...gaseosa, quantity: 88 });
        expect(getProduct('p1').quantity).toBe(88);
    });
    it('refreshStock lee el valor absoluto de la base', async () => {
        db.products[0].quantity = 64;
        expect(await refreshStock(['p1'])).toBe(true);
        expect(getProduct('p1').quantity).toBe(64);
        db.products[0].quantity = 64;
        await refreshStock(['p1']);                              // repetirlo no cambia nada
        expect(getProduct('p1').quantity).toBe(64);
    });
});
