// ============================================
// PRODUCTS.JS - Inventario compartido con la recepción
// ============================================
// Lee products + product_codes (las presentaciones) de la misma base. El POS no
// crea ni edita productos: eso se hace en SeArys Recepción.
import { sb, inventory } from './config.js';
import { logger } from './utils.js';
import { buildCodeIndex, lookupCode, norm, formatInternalCode } from './presentations.js';

const PAGE = 1000;   // Supabase devuelve como máximo 1000 filas por consulta
const byName = (a, b) => String(a.name).localeCompare(String(b.name));

let byId = new Map();
let codeIndex = { codes: new Map(), internal: new Map() };
let searchIndex = [];   // [{ product, hay }] texto ya normalizado, para buscar rápido

export const getProduct = (id) => byId.get(String(id));

/** Descarga TODO el inventario paginando y le cuelga a cada producto sus presentaciones.
 *  Lanza el error si falla, para que quien llama decida qué hacer. */
export async function cargarInventario() {
    const all = [];
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await sb.from('products').select('*').order('name').range(from, from + PAGE - 1);
        if (error) throw new Error('Error de Supabase: ' + error.message);
        if (!Array.isArray(data)) throw new Error('Respuesta inválida del servidor');
        all.push(...data);
        if (data.length < PAGE) break;
    }

    await attachCodes(all);

    inventory.length = 0;
    inventory.push(...all.sort(byName));
    reindex();
    return inventory;
}

async function attachCodes(products) {
    const byProduct = new Map();
    try {
        for (let from = 0; ; from += PAGE) {
            const { data, error } = await sb.from('product_codes').select('*').range(from, from + PAGE - 1);
            if (error) throw error;
            (data || []).forEach(c => {
                const k = String(c.product_id);
                if (!byProduct.has(k)) byProduct.set(k, []);
                byProduct.get(k).push(c);
            });
            if (!data || data.length < PAGE) break;
        }
    } catch (e) {
        // Sin product_codes el POS sigue vendiendo por unidad, pero hay que avisarlo.
        logger.error('No se pudieron cargar las presentaciones (product_codes): ' + (e.message || e));
        throw new Error('No se pudieron cargar las presentaciones: ' + (e.message || e));
    }
    products.forEach(p => {
        p.codes = (byProduct.get(String(p.id)) || []).sort((a, b) => a.units - b.units);
    });
}

function reindex() {
    byId = new Map(inventory.map(p => [String(p.id), p]));
    codeIndex = buildCodeIndex(inventory);
    searchIndex = inventory.map(product => ({
        product,
        hay: [
            norm(product.name),
            norm(product.barcode),
            formatInternalCode(product.internal_code),
            String(product.internal_code ?? ''),
            ...(product.codes || []).map(c => norm(c.code))
        ].join(' ')
    }));
}

/** Código exacto (barras de unidad, caja/display/etc. o interno) → { product, presentation }. */
export const findByCode = (raw) => lookupCode(codeIndex, raw);

/** Búsqueda por palabras sueltas, sin tildes ni mayúsculas ("coca 400"). */
export function searchProducts(query, limit = 8) {
    const tokens = norm(query).split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];

    const first = tokens[0];
    return searchIndex
        .filter(({ hay }) => tokens.every(t => hay.includes(t)))
        .map(({ product }) => product)
        .sort((a, b) => {
            // los nombres que EMPIEZAN con lo escrito van primero
            const sa = norm(a.name).startsWith(first) ? 0 : 1;
            const sb2 = norm(b.name).startsWith(first) ? 0 : 1;
            return sa - sb2 || byName(a, b);
        })
        .slice(0, limit);
}

/** Descuenta del inventario en memoria lo recién vendido (evita recargar miles de productos
 *  tras cada venta; el refresco periódico y el del servidor corrigen cualquier diferencia). */
export function applyStockDelta(items, sign = -1) {
    for (const it of items || []) {
        const p = byId.get(String(it.product_id));
        if (p) p.quantity = (Number(p.quantity) || 0) + sign * (Number(it.stock_units) || 0);
    }
}

/** Lee de la base el stock REAL de unos productos (tras vender o anular).
 *  Es un valor absoluto: si el aviso en vivo llega antes o después, el resultado es el mismo
 *  y nunca se descuenta dos veces. Devuelve false si no pudo consultar. */
export async function refreshStock(productIds) {
    const ids = [...new Set((productIds || []).map(String))];
    if (ids.length === 0) return true;
    try {
        const { data, error } = await sb.from('products').select('id, quantity').in('id', ids);
        if (error) throw error;
        for (const row of data) {
            const p = byId.get(String(row.id));
            if (p) p.quantity = row.quantity;
        }
        return true;
    } catch (e) {
        logger.warn('No se pudo leer el stock actualizado: ' + (e.message || e));
        return false;
    }
}

// Campos que cambian cómo se BUSCA un producto: si varían hay que reconstruir el índice.
const SEARCH_FIELDS = ['name', 'barcode', 'internal_code'];

/** Aplica una fila de `products` recibida en vivo. Devuelve:
 *  'unknown'   → el producto no está cargado (hay que recargar el inventario)
 *  'reindexed' → cambió algo que afecta la búsqueda
 *  'updated'   → solo stock/precios/otros datos */
export function applyProductChange(row) {
    const product = row && byId.get(String(row.id));
    if (!product) return 'unknown';
    const searchChanged = SEARCH_FIELDS.some(f => row[f] !== undefined && row[f] !== product[f]);
    const { codes } = product;          // las presentaciones viven aparte y no vienen en la fila
    Object.assign(product, row);
    product.codes = codes;
    if (searchChanged) { reindex(); return 'reindexed'; }
    return 'updated';
}
