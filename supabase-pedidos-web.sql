-- ============================================================
-- SeArys — Pedidos de la tienda virtual en el Punto de Venta
-- Se ejecuta UNA vez en el SQL Editor de Supabase (es seguro repetirlo),
-- DESPUÉS de supabase-pos.sql.
--
-- Qué hace:
--   1. Deja lista la tabla pending_orders (la que llena la tienda web) con los datos
--      del cliente y las columnas que usa el POS para atender el pedido.
--   2. web_create_order  → la usa la TIENDA. En una sola operación atómica:
--        · reserva el stock (descuenta de lo disponible lo que ya prometieron otros
--          pedidos pendientes, para no vender dos veces la última unidad),
--        · evita pedidos duplicados si el cliente reintenta (mismo order_number),
--        · rechaza el pedido si el precio cambió mientras compraba.
--   3. pos_complete_web_order → la usa el POS. Cobra la venta (pos_complete_sale),
--      descuenta el stock y marca el pedido como completado, todo o nada.
--   4. Publica pending_orders en Realtime: el POS recibe los pedidos al instante.
--
-- Cómo se reserva el stock: products.quantity NO se toca al llegar el pedido; se descuenta
-- cuando el POS lo cobra. Mientras tanto, el pedido "pendiente" cuenta como reservado
-- durante RESERVA_HORAS (24 h). Pasado ese tiempo la reserva se libera sola.
-- ============================================================

do $$
begin
    if to_regclass('public.products') is null then
        raise exception 'Falta la tabla products: ejecuta primero el SQL de la recepción.';
    end if;
    if to_regclass('public.pos_sales') is null or to_regprocedure('public.pos_complete_sale(jsonb,text,numeric,numeric,numeric,boolean,text,jsonb)') is null then
        raise exception 'Falta supabase-pos.sql: ejecútalo antes que este archivo.';
    end if;
end $$;

-- ── 1. Tabla de pedidos web ─────────────────────────────────
-- Si la tabla ya existía (la tienda la venía usando), solo se agregan las columnas que falten.
create table if not exists public.pending_orders (
    id           uuid primary key default gen_random_uuid(),
    order_number text        not null,
    items        jsonb       not null default '[]'::jsonb,   -- [{ product_id, quantity, name, price }]
    subtotal     numeric(14,2) not null default 0,
    total        numeric(14,2) not null default 0,           -- subtotal + domicilio
    status       text        not null default 'pending',
    created_at   timestamptz not null default now()
);

alter table public.pending_orders add column if not exists customer_name    text;
alter table public.pending_orders add column if not exists customer_phone   text;
alter table public.pending_orders add column if not exists customer_address text;
alter table public.pending_orders add column if not exists notes            text;
alter table public.pending_orders add column if not exists confirmed_at     timestamptz;  -- el negocio habló con el cliente
alter table public.pending_orders add column if not exists sale_id          uuid;         -- venta del POS que lo cobró
alter table public.pending_orders add column if not exists completed_at     timestamptz;
alter table public.pending_orders add column if not exists cancelled_at     timestamptz;
alter table public.pending_orders add column if not exists cancel_reason    text;
alter table public.pending_orders add column if not exists created_at       timestamptz not null default now();

-- Estados permitidos. Se reemplaza cualquier restricción vieja sobre "status";
-- NOT VALID: no revisa las filas antiguas, solo las nuevas.
do $$
declare r record;
begin
    for r in select conname from pg_constraint
              where conrelid = 'public.pending_orders'::regclass and contype = 'c'
                and pg_get_constraintdef(oid) ilike '%status%'
    loop
        execute format('alter table public.pending_orders drop constraint %I', r.conname);
    end loop;
    alter table public.pending_orders add constraint pending_orders_status_check
        check (status in ('pending', 'completed', 'cancelled')) not valid;
end $$;

-- Un número de pedido no se repite: es lo que hace seguro el reintento del cliente.
-- Si ya hubiera números repetidos de antes, no se crea el índice y solo se avisa.
do $$
begin
    create unique index if not exists pending_orders_number_uq on public.pending_orders (order_number);
exception when unique_violation then
    raise notice 'Hay order_number repetidos en pending_orders: limpia los duplicados y vuelve a ejecutar este archivo para evitar pedidos duplicados.';
end $$;
create index if not exists pending_orders_status_idx on public.pending_orders (status, created_at desc);

-- ── 2. Tienda: crear pedido (reserva stock + idempotente) ───
do $$
declare r record;
begin
    for r in select oid::regprocedure as sig from pg_proc
             where proname in ('web_create_order', 'pos_complete_web_order') and pronamespace = 'public'::regnamespace
    loop
        execute 'drop function ' || r.sig;
    end loop;
end $$;

create function public.web_create_order(
    p_order_number text,
    p_items        jsonb,                    -- [{ product_id, quantity, name, price }]
    p_subtotal     numeric,
    p_total        numeric,
    p_customer     jsonb default '{}'::jsonb -- { name, phone, address, notes }
) returns jsonb
language plpgsql
as $$
declare
    c_reserva_horas constant integer := 24;      -- cuánto tiempo "aparta" stock un pedido pendiente
    v_existing  public.pending_orders%rowtype;
    v_order     public.pending_orders%rowtype;
    v_item      jsonb;
    v_prod      record;
    v_qty       numeric;
    v_price     numeric;
    v_reserved  numeric;
    v_available numeric;
    v_sum       numeric := 0;
begin
    if p_order_number is null or length(trim(p_order_number)) = 0 then
        raise exception 'INVALID_ORDER';
    end if;

    -- Reintento del mismo pedido: se devuelve el que ya quedó guardado.
    select * into v_existing from public.pending_orders where order_number = p_order_number;
    if found then
        return jsonb_build_object('duplicate', true, 'order', to_jsonb(v_existing));
    end if;

    if p_items is null or jsonb_typeof(p_items) <> 'array'
       or jsonb_array_length(p_items) = 0 or jsonb_array_length(p_items) > 60 then
        raise exception 'INVALID_ORDER';
    end if;

    -- Bloquea los productos en orden fijo (igual que pos_complete_sale): dos pedidos
    -- —o un pedido y una venta del POS— sobre el mismo producto se atienden de a uno.
    perform 1
      from public.products
     where id::text in (select distinct e->>'product_id' from jsonb_array_elements(p_items) e)
     order by id
       for update;

    -- Otro pedido pudo haberse guardado mientras esperábamos el bloqueo.
    select * into v_existing from public.pending_orders where order_number = p_order_number;
    if found then
        return jsonb_build_object('duplicate', true, 'order', to_jsonb(v_existing));
    end if;

    for v_item in select * from jsonb_array_elements(p_items) loop
        v_qty   := (v_item->>'quantity')::numeric;
        v_price := (v_item->>'price')::numeric;
        if v_qty is null or v_qty <= 0 or v_qty <> trunc(v_qty) or v_price is null or v_price < 0 then
            raise exception 'INVALID_ORDER';
        end if;

        select * into v_prod from public.products where id::text = v_item->>'product_id';
        if not found then
            raise exception 'PRODUCT_NOT_FOUND:%', coalesce(v_item->>'product_id', '?');
        end if;

        -- El precio que vio el cliente debe ser el vigente.
        if round(coalesce(v_prod.sale_price, 0)) <> round(v_price) then
            raise exception 'PRICE_CHANGED:%', v_prod.id;
        end if;

        -- Disponible = stock − lo que ya prometieron otros pedidos pendientes y vigentes.
        select coalesce(sum((e->>'quantity')::numeric), 0) into v_reserved
          from public.pending_orders o,
               jsonb_array_elements(case when jsonb_typeof(o.items) = 'array' then o.items else '[]'::jsonb end) e
         where o.status = 'pending'
           and o.created_at > now() - make_interval(hours => c_reserva_horas)
           and e->>'product_id' = v_prod.id::text;

        v_available := coalesce(v_prod.quantity, 0) - v_reserved;
        if v_qty > v_available then
            raise exception 'OUT_OF_STOCK:%:%', v_prod.id, greatest(v_available, 0);
        end if;

        v_sum := v_sum + v_qty * v_price;
    end loop;

    -- El total del pedido (subtotal + domicilio) no puede ser menor que la suma de las líneas.
    if round(v_sum) <> round(coalesce(p_subtotal, -1)) or coalesce(p_total, -1) < p_subtotal then
        raise exception 'INVALID_TOTAL';
    end if;

    begin
        insert into public.pending_orders
            (order_number, items, subtotal, total, status,
             customer_name, customer_phone, customer_address, notes)
        values
            (p_order_number, p_items, p_subtotal, p_total, 'pending',
             nullif(p_customer->>'name', ''), nullif(p_customer->>'phone', ''),
             nullif(p_customer->>'address', ''), nullif(p_customer->>'notes', ''))
        returning * into v_order;
    exception when unique_violation then
        select * into v_existing from public.pending_orders where order_number = p_order_number;
        return jsonb_build_object('duplicate', true, 'order', to_jsonb(v_existing));
    end;

    return jsonb_build_object('duplicate', false, 'order', to_jsonb(v_order));
end;
$$;

-- ── 3. POS: cobrar un pedido web ────────────────────────────
-- Igual que pos_complete_sale (recibe lo que hay en el carrito del cajero, que pudo
-- quitar un producto agotado o cambiar cantidades) y además cierra el pedido en la misma
-- transacción: no puede quedar una venta cobrada con el pedido todavía "pendiente".
create function public.pos_complete_web_order(
    p_order_id        text,
    p_items           jsonb,
    p_payment_method  text    default null,
    p_amount_received numeric default null,
    p_discount        numeric default 0,
    p_expected_total  numeric default null,
    p_allow_negative  boolean default false,
    p_request_id      text    default null,
    p_payments        jsonb   default null
) returns jsonb
language plpgsql
as $$
declare
    v_order public.pending_orders%rowtype;
    v_sale  jsonb;
    v_prev  public.pos_sales%rowtype;
begin
    -- Reintento de un cobro que sí se guardó: se devuelve la misma venta.
    if p_request_id is not null then
        select * into v_prev from public.pos_sales where request_id = p_request_id;
        if found then
            return to_jsonb(v_prev);
        end if;
    end if;

    select * into v_order from public.pending_orders where id::text = p_order_id for update;
    if not found then
        raise exception 'ORDER_NOT_FOUND';
    end if;
    if v_order.status <> 'pending' then
        raise exception 'ORDER_NOT_PENDING';
    end if;

    v_sale := public.pos_complete_sale(
        p_items, p_payment_method, p_amount_received, p_discount,
        p_expected_total, p_allow_negative, p_request_id, p_payments
    );

    update public.pending_orders
       set status       = 'completed',
           sale_id      = (v_sale->>'id')::uuid,
           completed_at = now()
     where id = v_order.id;

    return v_sale;
end;
$$;

-- ── 4. Realtime: el POS ve los pedidos nuevos al instante ───
do $$
begin
    if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
       and not exists (select 1 from pg_publication_tables
                        where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'pending_orders') then
        alter publication supabase_realtime add table public.pending_orders;
    end if;
end $$;

-- ── 5. Permisos ─────────────────────────────────────────────
-- Hoy (desarrollo, sin RLS) todo funciona con la clave anon. Cuando actives RLS:
--   · La tienda usa SUPABASE_SERVICE_ROLE_KEY (ya soportado) y llama a web_create_order.
--   · El POS debe iniciar sesión (Supabase Auth) y necesita una política para "authenticated":
--       alter table public.pending_orders enable row level security;
--       create policy pending_orders_pos on public.pending_orders
--           for all to authenticated using (true) with check (true);
--   · Quita el grant a anon de pos_complete_web_order (la tienda no la necesita).
grant execute on function public.web_create_order(text, jsonb, numeric, numeric, jsonb) to anon, authenticated, service_role;
grant execute on function public.pos_complete_web_order(text, jsonb, text, numeric, numeric, numeric, boolean, text, jsonb) to anon, authenticated, service_role;

-- ── 6. Refrescar la caché de la API ─────────────────────────
-- Sin esto, Supabase puede tardar en "ver" las funciones nuevas y el POS responde
-- "Could not find the function ... in the schema cache".
notify pgrst, 'reload schema';

-- Para comprobar que quedaron instaladas (deben salir 2 filas):
--   select proname from pg_proc
--    where pronamespace = 'public'::regnamespace
--      and proname in ('web_create_order', 'pos_complete_web_order');
