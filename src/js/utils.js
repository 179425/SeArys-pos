// ============================================
// UTILS.JS - Utilidades base (sin dependencias del proyecto)
// ============================================
const DEV = !!import.meta.env?.DEV;

export const logger = {
    info:    (msg) => { if (DEV) console.log('ℹ️', msg); },
    success: (msg) => { if (DEV) console.log('✅', msg); },
    error:   (msg) => console.error('❌', msg),
    warn:    (msg) => console.warn('⚠️', msg)
};

export function $(id) {
    const el = document.getElementById(id);
    if (!el) logger.warn(`Elemento no encontrado: ${id}`);
    return el;
}

// Todo texto que venga de la base de datos pasa por aquí antes de usar innerHTML.
const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

// Fecha local (YYYY-MM-DD): toISOString usa UTC y en Colombia, después de las 7 pm, daba "mañana".
export function todayLocalISO() {
    const d = new Date();
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 10);
}

/** Inicio y fin (ISO/UTC) de un día interpretado en hora LOCAL. */
export function dayRangeISO(dateStr) {
    const start = new Date(`${dateStr}T00:00:00`);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { start: start.toISOString(), end: end.toISOString() };
}

export const dateTimeFmt = new Intl.DateTimeFormat('es-CO', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
});
export const timeFmt = new Intl.DateTimeFormat('es-CO', { hour: '2-digit', minute: '2-digit' });

/** Número de ticket con ceros: 42 → "000042". */
export const formatTicket = (n) => String(n ?? '').padStart(6, '0');

// ── Avisos (toast) ──────────────────────────────────────────
let notifyTimer = null;
export function notify(msg, type = 'success') {
    const box = $('msgBox');
    if (!box) return;
    box.textContent = msg;
    box.classList.toggle('error', type === 'error');
    box.classList.add('show');
    clearTimeout(notifyTimer);
    notifyTimer = setTimeout(() => box.classList.remove('show'), type === 'error' ? 5000 : 3000);
}

// Antes de escribir en la base se comprueba la red, para no fallar a medias.
export function requireOnline() {
    if (navigator.onLine) return true;
    notify('Sin conexión a internet. Intenta de nuevo cuando vuelva la red.', 'error');
    return false;
}

// ── Modales ─────────────────────────────────────────────────
export const openModal  = (id) => $(id)?.classList.add('active');
export const closeModal = (id) => $(id)?.classList.remove('active');
export const isModalOpen = () => !!document.querySelector('.modal.active');
