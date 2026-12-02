// ============================================
// MAIN.JS - Orquestador del punto de venta
// ============================================
import './styles.css';
import { $, logger, notify, isModalOpen } from './js/utils.js';
import { inventory, REFRESH_EVERY_MS } from './js/config.js';
import { cargarInventario } from './js/products.js';
import { renderCart, initCartEvents, clearCart, restoreSession, enableSessionSaving } from './js/cart.js';
import { initSearch, focusSearch, refreshSearch } from './js/search.js';
import { startRealtime, startOrdersRealtime } from './js/realtime.js';
import { initCheckout, openCheckout, closeCheckout, refreshCheckoutIfOpen } from './js/checkout.js';
import { initReceipt, closeReceipt } from './js/receipt.js';
import { initHistory, cargarVentas } from './js/history.js';
import {
    initWebOrders, cargarPedidosWeb, refreshWebOrdersBadge, onNewWebOrder, onWebOrdersChanged, revalidateActiveWebOrder
} from './js/webOrders.js';

// ── Navegación ──────────────────────────────────────────────
let view = 'venta';

function switchView(next) {
    view = next;
    $('viewVenta').classList.toggle('active', next === 'venta');
    $('viewHistorial').classList.toggle('active', next === 'historial');
    $('viewPedidos').classList.toggle('active', next === 'pedidos');
    document.querySelectorAll('.tab').forEach(t => {
        const on = t.dataset.view === next;
        t.classList.toggle('active', on);
        t.setAttribute('aria-selected', String(on));
    });
    if (next === 'historial') cargarVentas(true);
    else if (next === 'pedidos') cargarPedidosWeb(true);
    else focusSearch();
}

// ── Conexión ────────────────────────────────────────────────
function updateConnectionStatus(online) {
    const el = $('connectionIndicator');
    if (!el) return;
    el.textContent = online ? 'En línea' : 'Sin conexión';
    el.classList.toggle('offline', !online);
}

// ── Inventario (con reintentos) ─────────────────────────────
async function loadInventory({ quiet = false } = {}) {
    const MAX_RETRIES = 3;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            await cargarInventario();
            return true;
        } catch (error) {
            logger.error(`Error cargando inventario (intento ${attempt}/${MAX_RETRIES}): ${error.message}`);
            if (attempt < MAX_RETRIES) await new Promise(r => setTimeout(r, Math.min(1000 * 2 ** attempt, 5000)));
            else if (!quiet) notify('No se pudo cargar el inventario: ' + error.message, 'error');
        }
    }
    return false;
}

async function refreshInventory({ quiet = false } = {}) {
    const btn = $('refreshInventory');
    btn?.classList.add('spinning');
    const ok = await loadInventory({ quiet });
    btn?.classList.remove('spinning');
    if (ok) {
        renderCart();                   // precios y stock nuevos en las líneas
        if (!quiet) notify('Inventario actualizado');
    }
    return ok;
}

// ── Stock en vivo ───────────────────────────────────────────
function updateLiveStatus(live) {
    const el = $('connectionIndicator');
    if (!el || el.classList.contains('offline')) return;
    el.textContent = live ? 'En línea · en vivo' : 'En línea';
    el.title = live ? 'El stock y los precios se actualizan solos' : 'Actualización en vivo no disponible: el inventario se refresca cada 5 minutos';
}

function startLiveInventory() {
    startRealtime({
        onChange: () => { renderCart(); refreshSearch(); refreshCheckoutIfOpen(); },
        onReload: () => refreshInventory({ quiet: true }).then(() => { refreshSearch(); refreshCheckoutIfOpen(); }),
        onStatus: updateLiveStatus
    });
}

// ── Atajos de teclado ───────────────────────────────────────
function setupShortcuts() {
    document.addEventListener('keydown', (e) => {
        if (e.key === 'F2') {
            e.preventDefault();
            if (view !== 'venta') switchView('venta');
            if (!isModalOpen()) focusSearch();
        } else if (e.key === 'F4') {
            e.preventDefault();
            if (view === 'venta' && !isModalOpen()) openCheckout();
        } else if (e.key === 'Escape') {
            if ($('receiptModal')?.classList.contains('active')) { closeReceipt(); focusSearch(); }
            else if ($('checkoutModal')?.classList.contains('active')) closeCheckout();
        }
    });
}

// ── Arranque ────────────────────────────────────────────────
async function startApp() {
    document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => switchView(t.dataset.view)));
    $('refreshInventory').addEventListener('click', () => refreshInventory());
    $('chargeBtn').addEventListener('click', openCheckout);
    $('clearBtn').addEventListener('click', () => {
        if (confirm('¿Vaciar toda la venta?')) { clearCart(); focusSearch(); }
    });

    initSearch();
    initCartEvents(focusSearch);
    initCheckout();
    initReceipt(focusSearch);
    initHistory();
    initWebOrders({ onOpenSale: () => switchView('venta') });
    setupShortcuts();
    renderCart();

    updateConnectionStatus(navigator.onLine);
    window.addEventListener('online', () => { updateConnectionStatus(true); notify('Conexión restaurada'); refreshInventory({ quiet: true }); refreshWebOrdersBadge(); });
    window.addEventListener('offline', () => { updateConnectionStatus(false); notify('Sin conexión: no podrás cobrar hasta que vuelva internet', 'error'); });

    $('find').placeholder = 'Cargando inventario…';
    $('find').disabled = true;
    const ok = await loadInventory();
    $('find').disabled = false;
    $('find').placeholder = 'Escanea un código o escribe el nombre del producto…';

    // La venta a medias se restaura ya con el inventario cargado, validando cada línea
    if (ok) {
        if (restoreSession()) notify('Venta en curso restaurada');
        enableSessionSaving();
        revalidateActiveWebOrder();   // si era un pedido web, comprueba que siga pendiente
    }
    renderCart();
    focusSearch();
    if (ok) startLiveInventory();
    startOrdersRealtime({ onNew: onNewWebOrder, onChange: onWebOrdersChanged });

    // Respaldo del tiempo real: el contador de pedidos web se renueva cada minuto.
    setInterval(() => { if (navigator.onLine) refreshWebOrdersBadge(); }, 60 * 1000);

    // El stock y los precios cambian desde Recepción u otros puestos: se refrescan solos
    setInterval(() => {
        if (navigator.onLine && !isModalOpen() && inventory.length) refreshInventory({ quiet: true });
    }, REFRESH_EVERY_MS);
}

startApp();
