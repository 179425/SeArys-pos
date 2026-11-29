import { describe, it, expect } from 'vitest';
import {
    presentationsOf, presentationLabel, buildCodeIndex, lookupCode, parseQuantityPrefix,
    resolveLine, stockNeeds, stockIssues, discountAmount, cartTotals, quickCashOptions,
    formatInt, money, evaluatePayments
} from '../src/js/presentations.js';

const gaseosa = {
    id: 'p1', name: 'Gaseosa 400ml', barcode: '7701', internal_code: 12, sale_price: 1300, quantity: 100,
    codes: [
        { id: 'c-caja',    kind: 'caja',    code: 'CAJA-1', units: 12, price: 13000 },   // con precio propio
        { id: 'c-display', kind: 'display', code: 'DISP-1', units: 6,  price: null }     // sin precio: 6 × 1300
    ]
};
const galleta = { id: 'p2', name: 'Galleta', barcode: null, internal_code: 13, sale_price: 2000, quantity: 5, codes: [] };

describe('presentationsOf', () => {
    it('la unidad va primero y usa sale_price', () => {
        const [unit] = presentationsOf(gaseosa);
        expect(unit).toMatchObject({ codeId: null, units: 1, price: 1300, label: 'Unidad' });
    });
    it('presentación con precio propio lo respeta', () => {
        const caja = presentationsOf(gaseosa).find(p => p.codeId === 'c-caja');
        expect(caja).toMatchObject({ units: 12, price: 13000, explicitPrice: true, label: 'Caja ×12' });
    });
    it('presentación sin precio = unidades × precio de la unidad', () => {
        const display = presentationsOf(gaseosa).find(p => p.codeId === 'c-display');
        expect(display).toMatchObject({ units: 6, price: 7800, explicitPrice: false });
    });
    it('precio 0 también cuenta como "sin precio"', () => {
        const p = { ...gaseosa, codes: [{ id: 'x', kind: 'caja', code: 'X', units: 2, price: 0 }] };
        expect(presentationsOf(p)[1].price).toBe(2600);
    });
    it('producto sin presentaciones solo se vende por unidad', () => {
        expect(presentationsOf(galleta)).toHaveLength(1);
    });
    it('etiquetas', () => {
        expect(presentationLabel('caja', 24)).toBe('Caja ×24');
        expect(presentationLabel('unidad', 1)).toBe('Unidad');
    });
});

describe('lector de códigos', () => {
    const index = buildCodeIndex([gaseosa, galleta]);

    it('código de barras = unidad', () => {
        const hit = lookupCode(index, '7701');
        expect(hit.product.id).toBe('p1');
        expect(hit.presentation.codeId).toBeNull();
    });
    it('código de caja devuelve esa presentación, no 12 unidades sueltas', () => {
        const hit = lookupCode(index, 'caja-1');   // sin importar mayúsculas
        expect(hit.product.id).toBe('p1');
        expect(hit.presentation).toMatchObject({ codeId: 'c-caja', units: 12, price: 13000 });
    });
    it('código interno numérico, con o sin ceros a la izquierda', () => {
        expect(lookupCode(index, '13').product.id).toBe('p2');
        expect(lookupCode(index, '00013').product.id).toBe('p2');
    });
    it('el código de barras gana sobre el interno si coinciden', () => {
        const a = { id: 'a', name: 'A', barcode: '13', internal_code: 1, sale_price: 100, codes: [] };
        const b = { id: 'b', name: 'B', barcode: null, internal_code: 13, sale_price: 100, codes: [] };
        expect(lookupCode(buildCodeIndex([a, b]), '13').product.id).toBe('a');
    });
    it('código desconocido o vacío', () => {
        expect(lookupCode(index, 'nada')).toBeNull();
        expect(lookupCode(index, '  ')).toBeNull();
    });
    it('prefijo de cantidad', () => {
        expect(parseQuantityPrefix('5*7701')).toEqual({ qty: 5, code: '7701' });
        expect(parseQuantityPrefix('3 x CAJA-1')).toEqual({ qty: 3, code: 'CAJA-1' });
        expect(parseQuantityPrefix('7701')).toEqual({ qty: 1, code: '7701' });
    });
});

describe('líneas, stock y totales', () => {
    it('2 cajas de 12 descuentan 24 unidades y cobran 2 × precio de caja', () => {
        const l = resolveLine(gaseosa, 'c-caja', 2);
        expect(l.total).toBe(26000);
        expect(l.stockUnits).toBe(24);
    });
    it('línea de una presentación que ya no existe → null', () => {
        expect(resolveLine(gaseosa, 'borrada', 1)).toBeNull();
    });
    it('el stock se suma por producto entre unidad y presentaciones', () => {
        const lines = [resolveLine(gaseosa, null, 1), resolveLine(gaseosa, 'c-caja', 2), resolveLine(gaseosa, 'c-display', 1)];
        expect(stockNeeds(lines).get('p1')).toBe(1 + 24 + 6);
    });
    it('detecta stock insuficiente contando todas las líneas del producto', () => {
        const justo = [resolveLine(galleta, null, 5)];
        expect(stockIssues(justo)).toEqual([]);
        const dos = [resolveLine(galleta, null, 3), resolveLine(galleta, null, 3)];   // 6 > 5
        expect(stockIssues(dos)).toEqual([{ productId: 'p2', name: 'Galleta', needed: 6, available: 5 }]);
    });
    it('totales: igual que el servidor (1 unidad + 2 cajas + 1 display = 35.100)', () => {
        const lines = [resolveLine(gaseosa, null, 1), resolveLine(gaseosa, 'c-caja', 2), resolveLine(gaseosa, 'c-display', 1)];
        expect(cartTotals(lines)).toMatchObject({ subtotal: 35100, units: 31, discount: 0, total: 35100 });
    });
});

describe('descuento', () => {
    it('en pesos y en porcentaje', () => {
        expect(discountAmount(13000, 'amount', 1300)).toBe(1300);
        expect(discountAmount(13000, 'percent', 10)).toBe(1300);
    });
    it('nunca supera el subtotal ni es negativo', () => {
        expect(discountAmount(5000, 'amount', 99999)).toBe(5000);
        expect(discountAmount(5000, 'percent', 250)).toBe(5000);
        expect(discountAmount(5000, 'amount', -10)).toBe(0);
    });
    it('el total resta el descuento', () => {
        const lines = [resolveLine(gaseosa, 'c-caja', 1)];
        expect(cartTotals(lines, 1300).total).toBe(11700);
    });
});

describe('efectivo y formato', () => {
    it('billetes rápidos: el exacto primero y solo los que alcanzan', () => {
        const opts = quickCashOptions(11700);
        expect(opts[0]).toBe(11700);
        expect(opts.every(o => o >= 11700)).toBe(true);
        expect(opts).toContain(20000);
        expect(opts.length).toBeLessThanOrEqual(5);
    });
    it('billetes redondos, no múltiplos raros', () => {
        expect(quickCashOptions(62370)).toEqual([62370, 65000, 70000, 80000, 100000]);
        expect(quickCashOptions(1300)).toEqual([1300, 2000, 5000, 10000, 20000]);
        expect(quickCashOptions(20000)).toEqual([20000, 50000, 100000]);
    });
    it('pesos con punto de miles, también 4 cifras', () => {
        expect(formatInt(1300)).toBe('1.300');
        expect(formatInt(1234567)).toBe('1.234.567');
        expect(formatInt(0)).toBe('0');
        expect(money(13000)).toBe('$13.000');
        expect(money(-500)).toBe('$-500');
    });
});

describe('pago mixto', () => {
    it('efectivo + transferencia exactos', () => {
        const r = evaluatePayments(13000, [{ method: 'efectivo', amount: 5000 }, { method: 'transferencia', amount: 8000 }]);
        expect(r).toMatchObject({ ok: true, change: 0 });
        expect(r.payments).toEqual([{ method: 'efectivo', amount: 5000 }, { method: 'transferencia', amount: 8000 }]);
    });
    it('el cambio sale del efectivo y el efectivo neto descuenta el cambio', () => {
        const r = evaluatePayments(13000, [{ method: 'efectivo', amount: 10000 }, { method: 'transferencia', amount: 8000 }]);
        expect(r).toMatchObject({ ok: true, change: 5000 });
        expect(r.payments).toEqual([{ method: 'efectivo', amount: 5000 }, { method: 'transferencia', amount: 8000 }]);
    });
    it('lo cobrado por medio siempre suma el total', () => {
        const r = evaluatePayments(62370, [{ method: 'efectivo', amount: 100000 }, { method: 'tarjeta', amount: 20000 }]);
        expect(r.payments.reduce((a, p) => a + p.amount, 0)).toBe(62370);
    });
    it('transferencia o tarjeta que pasan del total se rechazan (no dan cambio)', () => {
        const r = evaluatePayments(13000, [{ method: 'transferencia', amount: 14000 }]);
        expect(r).toMatchObject({ ok: false, reason: 'NONCASH_EXCEEDS_TOTAL', excess: 1000 });
    });
    it('pago incompleto indica cuánto falta', () => {
        const r = evaluatePayments(13000, [{ method: 'efectivo', amount: 5000 }, { method: 'tarjeta', amount: 5000 }]);
        expect(r).toMatchObject({ ok: false, reason: 'SHORT', remaining: 3000 });
    });
    it('un solo medio funciona igual que antes', () => {
        expect(evaluatePayments(13000, [{ method: 'efectivo', amount: 20000 }])).toMatchObject({ ok: true, change: 7000, payments: [{ method: 'efectivo', amount: 13000 }] });
        expect(evaluatePayments(13000, [{ method: 'tarjeta', amount: 13000 }]).payments).toEqual([{ method: 'tarjeta', amount: 13000 }]);
    });
    it('ignora montos vacíos o negativos', () => {
        expect(evaluatePayments(1000, [{ method: 'efectivo', amount: '' }, { method: 'tarjeta', amount: -5 }]).ok).toBe(false);
    });
});
