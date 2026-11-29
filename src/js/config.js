// ============================================
// CONFIG.JS - Supabase, datos del negocio y estado compartido
// ============================================
// Usa la MISMA base de datos que SeArys Recepción: mismos products y product_codes.
// inventory y cart se mutan EN SITIO (push, splice, length = 0): los bindings
// ES6 importados son de solo lectura.
import { createClient } from '@supabase/supabase-js';

// La clave "anon" es pública por diseño: la seguridad real depende de las políticas RLS.
export const SUPABASE_URL = 'https://megjcvscblwxikirqchw.supabase.co';
export const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1lZ2pjdnNjYmx3eGlraXJxY2h3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjMzNDE4OTQsImV4cCI6MjA3ODkxNzg5NH0.Kd9ZdnUf5hF92B84vh3RUA00vsR5ohbFjHkqRp645QA';

export const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

// Encabezado del recibo impreso. Edita estos textos con los datos reales del negocio.
export const BUSINESS = {
    name:    'SeArys',
    nit:     '',                 // ej. 'NIT 900.123.456-7'
    address: '',
    phone:   '',
    footer:  '¡Gracias por su compra!'
};

export const PAYMENT_METHODS = {
    efectivo:      'Efectivo',
    tarjeta:       'Tarjeta',
    transferencia: 'Transferencia',
    mixto:         'Mixto'
};

export const SALES_PAGE_SIZE = 25;
export const REFRESH_EVERY_MS = 5 * 60 * 1000;   // el inventario se refresca solo cada 5 min

// Estado compartido
export const inventory = [];   // productos con p.codes = presentaciones (caja, display…)
export const cart      = [];   // líneas: { productId, codeId | null, qty }
