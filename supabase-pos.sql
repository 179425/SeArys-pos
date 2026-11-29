-- ============================================================
-- SeArys Punto de Venta — esquema para Supabase
-- Se ejecuta UNA vez en el SQL Editor, sobre la MISMA base de la recepción.
-- Es seguro repetirlo (idempotente). No modifica products, suppliers ni receptions.
-- Todo lo que crea lleva el prefijo pos_ (tabla, secuencia, índices, política y funciones)
-- para no chocar con otras tablas o funciones de tu base (p. ej. una tabla "sales" existente).
--
-- Requisito: haber corrido antes supabase-schema.sql (o, como mínimo,
-- supabase-codigos-productos.sql), porque la venta por presentaciones
-- usa products.internal_code y la tabla product_codes.
-- ============================================================

do $$
begin
    if to_regclass('public.products') is null then
        raise exception 'Falta la tabla products: ejecuta primero supabase-schema.sql de la recepción.';
    end if;
    if to_regclass('public.product_codes') is null then
        raise exception 'Falta la tabla product_codes: ejecuta primero supabase-codigos-productos.sql de la recepción.';
    end if;
end $$;

create extension if not exists pgcrypto;   -- gen_random_uuid()

-- ── Ventas ──────────────────────────────────────────────────
-- items (jsonb) guarda una "foto" de cada línea al momento de vender:
-- nombre, presentación, unidades, precio, costo e IVA. Así el historial
-- no cambia aunque después cambien los precios del producto.
create sequence if not exists public.pos_sales_number_seq;

create table if not exists public.pos_sales (
    id              uuid primary key default gen_random_uuid(),
    sale_number     bigint        not null default nextval('public.pos_sales_number_seq'),  -- n.º de ticket
    items           jsonb         not null default '[]'::jsonb,
    total_items     numeric(14,2) not null default 0,   -- unidades físicas vendidas
    subtotal        numeric(14,2) not null default 0,   -- suma de líneas, antes del descuento
    discount        numeric(14,2) not null default 0,
    total_iva       numeric(14,2) not null default 0,   -- IVA incluido en el total (informativo)
    total_amount    numeric(14,2) not null default 0,   -- subtotal - descuento
    payment_method  text          not null default 'efectivo'
                    check (payment_method in ('efectivo','tarjeta','transferencia','mixto')),
    amount_received numeric(14,2) not null default 0,
    change_given    numeric(14,2) not null default 0,
    payments        jsonb         not null default '[]'::jsonb,   -- [{method, amount}] cobrado por medio (efectivo ya sin el cambio)
    status          text          not null default 'completed'
                    check (status in ('completed','voided')),
    voided_at       timestamptz,
    void_reason     text,
    request_id      text,                                -- evita duplicar la venta si se reintenta (ver pos_complete_sale)
    created_at      timestamptz   not null default now()
);

-- Si la tabla ya existía de una versión anterior de este script:
alter table public.pos_sales add column if not exists request_id text;
alter table public.pos_sales add column if not exists payments jsonb not null default '[]'::jsonb;

-- Pago mixto: amplía los valores permitidos (también si el script ya se había ejecutado antes).
alter table public.pos_sales drop constraint if exists pos_sales_payment_method_check;
alter table public.pos_sales add constraint pos_sales_payment_method_check
    check (payment_method in ('efectivo','tarjeta','transferencia','mixto'));

alter sequence public.pos_sales_number_seq owned by public.pos_sales.sale_number;

create unique index if not exists pos_sales_number_uq  on public.pos_sales (sale_number);
create index        if not exists pos_sales_created_idx on public.pos_sales (created_at desc);
create unique index if not exists pos_sales_request_uq  on public.pos_sales (request_id) where request_id is not null;

-- ── Función atómica: registra la venta y descuenta el stock ──
-- El servidor es la fuente de verdad: recibe SOLO (producto, presentación, cantidad)
-- y calcula precios, unidades y totales con los datos de la base.
--   · Presentación (caja, display…) = fila de product_codes (units y price).
--     Sin price propio se vende a: unidades × precio de la unidad.
--   · El stock (products.quantity) siempre está en UNIDADES:
--     2 cajas de 12 descuentan 24.
--   · p_expected_total es lo que vio el cajero; si el precio cambió mientras
--     tanto se rechaza con PRICE_CHANGED en vez de cobrar otro valor.
--   · Pago: p_payments = [{method, amount}] permite combinar medios (p. ej. parte en
--     efectivo y parte por transferencia). Tarjeta y transferencia no pueden pasar del
--     total (no generan cambio); el cambio sale solo del efectivo. Sin p_payments se usa
--     el modo simple (p_payment_method + p_amount_received).
--   · p_request_id identifica el intento de cobro. Si la red se corta justo al
--     cobrar y el cajero reintenta, se devuelve la MISMA venta en vez de
--     registrar otra y descontar el stock dos veces.
do $$
declare r record;
begin
    for r in select oid::regprocedure as sig from pg_proc
             where proname in ('pos_complete_sale', 'pos_void_sale') and pronamespace = 'public'::regnamespace
    loop
        execute 'drop function ' || r.sig;
    end loop;
end $$;

create function public.pos_complete_sale(
    p_items           jsonb,                  -- [{ product_id, code_id|null, qty }]
    p_payment_method  text    default null,
    p_amount_received numeric default null,
    p_discount        numeric default 0,
    p_expected_total  numeric default null,
    p_allow_negative  boolean default false,
    p_request_id      text    default null,
    p_payments        jsonb   default null     -- [{ method, amount }]
) returns jsonb
language plpgsql
as $$
declare
    v_item        jsonb;
    v_prod        record;
    v_code        record;
    v_qty         numeric;
    v_units       integer;
    v_kind        text;
    v_label       text;
    v_pack_price  numeric;
    v_line_total  numeric;
    v_stock_units numeric;
    v_iva_rate    numeric;
    v_extra_rate  numeric;
    v_line_iva    numeric;
    v_lines       jsonb   := '[]'::jsonb;
    v_subtotal    numeric := 0;
    v_iva_total   numeric := 0;
    v_units_total numeric := 0;
    v_discount    numeric := coalesce(p_discount, 0);
    v_total       numeric;
    v_received    numeric;
    v_change      numeric;
    v_cash        numeric := 0;       -- efectivo entregado por el cliente
    v_card        numeric := 0;
    v_transfer    numeric := 0;
    v_cash_net    numeric;            -- efectivo que realmente se queda (sin el cambio)
    v_net         jsonb   := '[]'::jsonb;
    v_method      text;
    v_pay         jsonb;
    v_amt         numeric;
    v_sale        public.pos_sales%rowtype;
begin
    if p_request_id is not null then
        select * into v_sale from public.pos_sales where request_id = p_request_id;
        if found then
            return to_jsonb(v_sale);          -- reintento de una venta que sí se guardó
        end if;
    end if;

    if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
        raise exception 'EMPTY_SALE';
    end if;
    if p_payments is not null then
        if jsonb_typeof(p_payments) <> 'array' or jsonb_array_length(p_payments) = 0 then
            raise exception 'INVALID_PAYMENT_METHOD';
        end if;
        for v_pay in select * from jsonb_array_elements(p_payments) loop
            v_amt := coalesce((v_pay->>'amount')::numeric, 0);
            if v_amt < 0 then
                raise exception 'INVALID_PAYMENT_AMOUNT';
            end if;
            case v_pay->>'method'
                when 'efectivo'      then v_cash     := v_cash     + v_amt;
                when 'tarjeta'       then v_card     := v_card     + v_amt;
                when 'transferencia' then v_transfer := v_transfer + v_amt;
                else raise exception 'INVALID_PAYMENT_METHOD';
            end case;
        end loop;
    elsif p_payment_method is null or p_payment_method not in ('efectivo', 'tarjeta', 'transferencia') then
        raise exception 'INVALID_PAYMENT_METHOD';
    end if;

    -- Bloquea los productos de la venta en orden fijo: dos ventas simultáneas
    -- del mismo producto no se pisan ni se bloquean entre sí.
    perform 1
      from public.products
     where id::text in (select distinct e->>'product_id' from jsonb_array_elements(p_items) e)
     order by id
       for update;

    for v_item in select * from jsonb_array_elements(p_items) loop
        v_qty := (v_item->>'qty')::numeric;
        if v_qty is null or v_qty <= 0 then
            raise exception 'INVALID_QTY';
        end if;

        -- Se relee por línea: si el mismo producto aparece como unidad y como caja,
        -- la segunda línea ya ve el stock descontado por la primera.
        select * into v_prod from public.products where id::text = v_item->>'product_id';
        if not found then
            raise exception 'PRODUCT_NOT_FOUND: %', coalesce(v_item->>'product_id', '?');
        end if;

        v_units      := 1;
        v_kind       := 'unidad';
        v_pack_price := coalesce(v_prod.sale_price, 0);

        if nullif(v_item->>'code_id', '') is not null then
            select * into v_code from public.product_codes
             where id::text = v_item->>'code_id' and product_id = v_prod.id;
            if not found then
                raise exception 'PRESENTATION_NOT_FOUND: %', v_prod.name;
            end if;
            v_units      := v_code.units;
            v_kind       := v_code.kind;
            v_pack_price := case when coalesce(v_code.price, 0) > 0
                                 then v_code.price
                                 else v_code.units * coalesce(v_prod.sale_price, 0) end;
        end if;

        if v_pack_price <= 0 then
            raise exception 'NO_PRICE: %', v_prod.name;
        end if;

        v_stock_units := v_qty * v_units;
        if not p_allow_negative and coalesce(v_prod.quantity, 0) < v_stock_units then
            raise exception 'INSUFFICIENT_STOCK: %', v_prod.name;
        end if;

        update public.products
           set quantity = coalesce(quantity, 0) - v_stock_units
         where id = v_prod.id;

        v_label := case when v_units > 1
                        then initcap(v_kind) || ' ×' || v_units
                        else 'Unidad' end;

        v_line_total := round(v_qty * v_pack_price, 2);

        -- El precio de venta ya incluye impuestos: se extrae la parte de IVA incluida.
        v_iva_rate   := coalesce(v_prod.iva_rate, 0);
        v_extra_rate := coalesce(v_prod.extra_tax_rate, 0);
        v_line_iva   := round(v_line_total * v_iva_rate / (100 + v_iva_rate + v_extra_rate), 2);

        v_subtotal    := v_subtotal    + v_line_total;
        v_iva_total   := v_iva_total   + v_line_iva;
        v_units_total := v_units_total + v_stock_units;

        v_lines := v_lines || jsonb_build_array(jsonb_build_object(
            'product_id',    v_prod.id::text,
            'code_id',       nullif(v_item->>'code_id', ''),
            'internal_code', v_prod.internal_code,
            'name',          v_prod.name,
            'kind',          v_kind,
            'label',         v_label,
            'units',         v_units,
            'qty',           v_qty,
            'stock_units',   v_stock_units,          -- lo que descontó del inventario
            'unit_price',    v_pack_price,           -- precio de UNA presentación
            'line_total',    v_line_total,
            'iva',           v_line_iva,
            'cost',          round(v_stock_units * coalesce(v_prod.purchase_price, 0), 2)
        ));
    end loop;

    if v_discount < 0 or v_discount > v_subtotal then
        raise exception 'INVALID_DISCOUNT';
    end if;
    v_total := v_subtotal - v_discount;

    if p_expected_total is not null and round(p_expected_total) <> round(v_total) then
        raise exception 'PRICE_CHANGED: %', v_total;
    end if;

    -- El descuento reduce también el IVA incluido, en proporción.
    if v_subtotal > 0 then
        v_iva_total := round(v_iva_total * v_total / v_subtotal, 2);
    end if;

    if p_payments is null then
        -- Modo simple: un solo medio por el total
        if p_payment_method = 'efectivo' then
            v_cash := coalesce(p_amount_received, v_total);
        elsif p_payment_method = 'tarjeta' then
            v_card := v_total;
        else
            v_transfer := v_total;
        end if;
    end if;

    if v_card + v_transfer > v_total then
        raise exception 'NONCASH_EXCEEDS_TOTAL';     -- tarjeta/transferencia no dan cambio
    end if;
    v_received := v_cash + v_card + v_transfer;
    if v_received < v_total then
        raise exception 'INSUFFICIENT_PAYMENT';
    end if;
    v_change   := v_received - v_total;
    v_cash_net := v_cash - v_change;                 -- nunca negativo: v_total - tarjeta - transferencia

    if v_cash_net > 0 then
        v_net := v_net || jsonb_build_array(jsonb_build_object('method', 'efectivo', 'amount', v_cash_net));
    end if;
    if v_card > 0 then
        v_net := v_net || jsonb_build_array(jsonb_build_object('method', 'tarjeta', 'amount', v_card));
    end if;
    if v_transfer > 0 then
        v_net := v_net || jsonb_build_array(jsonb_build_object('method', 'transferencia', 'amount', v_transfer));
    end if;
    v_method := case jsonb_array_length(v_net)
                    when 0 then 'efectivo'           -- venta de $0 (descuento total)
                    when 1 then v_net->0->>'method'
                    else 'mixto' end;

    insert into public.pos_sales
        (items, total_items, subtotal, discount, total_iva, total_amount,
         payment_method, amount_received, change_given, request_id, payments)
    values
        (v_lines, v_units_total, v_subtotal, v_discount, v_iva_total, v_total,
         v_method, v_received, v_change, nullif(p_request_id, ''), v_net)
    returning * into v_sale;

    return to_jsonb(v_sale);
end;
$$;

-- ── Anular una venta: devuelve el stock y la marca como anulada ──
create function public.pos_void_sale(
    p_sale_id text,
    p_reason  text default null
) returns jsonb
language plpgsql
as $$
declare
    v_sale public.pos_sales%rowtype;
    v_item jsonb;
begin
    select * into v_sale from public.pos_sales where id::text = p_sale_id for update;
    if not found then
        raise exception 'SALE_NOT_FOUND';
    end if;
    if v_sale.status = 'voided' then
        raise exception 'ALREADY_VOIDED';
    end if;

    perform 1
      from public.products
     where id::text in (select distinct e->>'product_id' from jsonb_array_elements(v_sale.items) e)
     order by id
       for update;

    for v_item in select * from jsonb_array_elements(v_sale.items) loop
        update public.products
           set quantity = coalesce(quantity, 0) + coalesce((v_item->>'stock_units')::numeric, 0)
         where id::text = v_item->>'product_id';
    end loop;

    update public.pos_sales
       set status      = 'voided',
           voided_at   = now(),
           void_reason = nullif(trim(coalesce(p_reason, '')), '')
     where id = v_sale.id
    returning * into v_sale;

    return to_jsonb(v_sale);
end;
$$;

-- ── Stock en vivo (Supabase Realtime) ───────────────────────
-- Publica los cambios de products y product_codes para que el POS vea el stock y los
-- precios al instante, sin refrescar la página. Solo agrega esas tablas a la publicación
-- de Realtime (no cambia datos ni permisos). Si ya estaban, no hace nada.
do $$
declare t text;
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
        foreach t in array array['products', 'product_codes'] loop
            if not exists (select 1 from pg_publication_tables
                            where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
                execute format('alter publication supabase_realtime add table public.%I', t);
            end if;
        end loop;
    end if;
end $$;

-- ── Seguridad (RLS) ─────────────────────────────────────────
-- Igual que la recepción: clave "anon" sin inicio de sesión, acceso total.
-- Para algo más estricto, activa Supabase Auth y cambia "to anon" por "to authenticated".
alter table public.pos_sales enable row level security;
drop policy if exists pos_sales_all on public.pos_sales;
create policy pos_sales_all on public.pos_sales for all to anon, authenticated using (true) with check (true);

grant execute on function public.pos_complete_sale(jsonb, text, numeric, numeric, numeric, boolean, text, jsonb) to anon, authenticated;
grant execute on function public.pos_void_sale(text, text) to anon, authenticated;
