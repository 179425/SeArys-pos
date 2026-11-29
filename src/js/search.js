// ============================================
// SEARCH.JS - Buscador + lector de códigos de barras
// ============================================
// El lector USB/Bluetooth funciona como un teclado: escribe el código y manda Enter.
//   · Código de unidad       → 1 unidad
//   · Código de caja/display → UNA presentación (no 12 unidades sueltas)
//   · "5*código"             → 5 de esa presentación
// A mano: se busca por nombre y se elige la presentación con su botón.
import { $, notify, escapeHtml } from './utils.js';
import { inventory } from './config.js';
import { searchProducts, findByCode } from './products.js';
import { presentationsOf, parseQuantityPrefix, formatInternalCode, money, formatInt } from './presentations.js';
import { addToCart } from './cart.js';

let timer = null;
let results = [];
let active = 0;

export function focusSearch() {
    const input = $('find');
    if (input) { input.focus(); input.select(); }
}

function hideResults() {
    const box = $('searchResults');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    results = [];
    active = 0;
}

/** Repinta la lista abierta (el stock o los precios cambiaron en vivo). */
export function refreshSearch() {
    const box = $('searchResults');
    if (box && !box.hidden) render();
}

export function cancelSearch() {
    clearTimeout(timer);
    hideResults();
}

function reset() {
    const input = $('find');
    if (input) input.value = '';
    cancelSearch();
    input?.focus();
}

function render() {
    const input = $('find');
    const box = $('searchResults');
    if (!input || !box) return;

    const { qty, code } = parseQuantityPrefix(input.value);
    results = searchProducts(code);
    active = Math.min(active, Math.max(results.length - 1, 0));

    if (!code) { hideResults(); return; }
    box.hidden = false;

    if (results.length === 0) {
        box.innerHTML = `<div class="search-empty">Sin resultados para «${escapeHtml(code)}»</div>`;
        return;
    }

    box.innerHTML = results.map((p, i) => {
        const pres = presentationsOf(p);
        const stock = Number(p.quantity) || 0;
        const stockHtml = stock > 0
            ? `Stock: ${formatInt(stock)}`
            : `<span class="stock-out">Sin stock</span>`;
        const packs = pres.slice(1).map((x, j) => `
            <button type="button" class="pres-btn" data-pi="${j + 1}" title="Agregar ${escapeHtml(x.label)}">
                ${escapeHtml(x.label)} <b>${money(x.price)}</b>
            </button>`).join('');

        return `
            <div class="search-item${i === active ? ' active' : ''}" data-i="${i}">
                <div class="search-item-top">
                    <div class="search-item-name">${p.internal_code != null ? `<span class="code-chip">${formatInternalCode(p.internal_code)}</span>` : ''}${escapeHtml(p.name)}</div>
                    <div class="search-item-price">${money(pres[0].price)}</div>
                </div>
                <div class="search-item-meta">
                    <span>${stockHtml}</span>
                    ${qty > 1 ? `<span class="chip">×${qty}</span>` : ''}
                    ${packs ? `<span class="pres-list">${packs}</span>` : ''}
                </div>
            </div>`;
    }).join('');
}

function addFromResult(index, presIndex = 0) {
    const product = results[index];
    if (!product) return;
    const { qty } = parseQuantityPrefix($('find').value);
    const pres = presentationsOf(product)[presIndex];
    if (pres && addToCart(product, pres, qty)) reset();
}

function onEnter() {
    const input = $('find');
    const raw = input.value.trim();
    if (!raw) return;
    cancelSearch();   // descarta la búsqueda pendiente del último carácter del lector

    if (inventory.length === 0) { notify('El inventario aún se está cargando…', 'error'); return; }

    const { qty, code } = parseQuantityPrefix(raw);

    // 1) código exacto (lector de barras)
    const hit = findByCode(code);
    if (hit) {
        if (addToCart(hit.product, hit.presentation, qty)) reset();
        return;
    }

    // 2) escribió un nombre: se agrega el resultado resaltado, por unidad
    results = searchProducts(code);
    if (results.length > 0) {
        addFromResult(Math.min(active, results.length - 1));
        return;
    }

    notify(`No se encontró «${code}»`, 'error');
    input.select();
}

export function initSearch() {
    const input = $('find');
    const box = $('searchResults');
    if (!input || !box) return;

    input.addEventListener('input', () => {
        clearTimeout(timer);
        active = 0;
        timer = setTimeout(render, 100);   // el valor se lee al ejecutar: nunca usa texto viejo
    });

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); onEnter(); }
        else if (e.key === 'Escape' && input.value) { e.preventDefault(); e.stopPropagation(); reset(); }
        else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && results.length) {
            e.preventDefault();
            active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
            box.querySelectorAll('.search-item').forEach((el, i) => el.classList.toggle('active', i === active));
            box.querySelector('.search-item.active')?.scrollIntoView({ block: 'nearest' });
        }
    });

    box.addEventListener('click', (e) => {
        const item = e.target.closest('.search-item');
        if (!item) return;
        const pb = e.target.closest('.pres-btn');
        addFromResult(Number(item.dataset.i), pb ? Number(pb.dataset.pi) : 0);
    });

    // clic fuera: cerrar la lista
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.field-search')) cancelSearch();
    });
}
