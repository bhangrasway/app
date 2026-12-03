-- ============================================================================
-- COMPETITION: the student picks the seat of each parent / guest while booking.
-- Run once in the Supabase SQL editor, AFTER competition_seats.sql and competition_guests_songs.sql. Safe to re-run.
--
--   comp_taken_seats()                         every taken seat of the event (seat ids only, no names) -> the map greys them out
--   add_my_coupon_by_phone(... , p_seat)       NEW: adds the guest AND the seat in one step (seat is required)
--   set_my_coupon_seat_by_phone(...)           choose / change the seat of a guest that is already on the list
--   get_my_coupons_by_phone                    now also returns each guest's seat
--
-- Seats a guest may take: Platea D-H, J (left) and P-U (right), and the whole Galleria.
-- NOT allowed: rows A-C / M-O (judges, special guests: the organiser decides) and rows K, L, V, Z (our students).
-- A seat can only be taken once (unique (event_id, seat) in comp_seats), so two families can never get the same seat.
-- ============================================================================

-- Is this a seat a guest may take? 'D-5', 'GB-7' ...
create or replace function public._comp_guest_seat_ok(p_seat text)
returns boolean
language plpgsql
immutable
as $$
declare
    v_seat text := upper(trim(coalesce(p_seat, '')));
    v_row text;
    v_num int;
    v_max int;
begin
    if v_seat !~ '^[A-Z]{1,2}-[0-9]{1,2}$' then
        return false;
    end if;
    v_row := split_part(v_seat, '-', 1);
    v_num := split_part(v_seat, '-', 2)::int;
    v_max := case v_row
        when 'D' then 9 when 'E' then 9 when 'F' then 9 when 'G' then 9 when 'H' then 9 when 'J' then 8
        when 'P' then 9 when 'Q' then 9 when 'R' then 9 when 'S' then 9 when 'T' then 9 when 'U' then 8
        when 'GA' then 16 when 'GB' then 16 when 'GC' then 16 when 'GD' then 14
        when 'GE' then 12 when 'GF' then 12 when 'GG' then 13 when 'GH' then 13
        else 0 end;
    return v_num between 1 and v_max;
end;
$$;
revoke execute on function public._comp_guest_seat_ok(text) from public, anon;

-- Taken seats (ids only): the member app greys them out on the map.
create or replace function public.comp_taken_seats()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
begin
    v_event := public._comp_current_event();
    if v_event.id is null then
        return '[]'::jsonb;
    end if;
    return coalesce((select jsonb_agg(s.seat order by s.seat) from public.comp_seats s where s.event_id = v_event.id), '[]'::jsonb);
end;
$$;
grant execute on function public.comp_taken_seats() to anon;

-- my guests + my family code + the seat of each guest
create or replace function public.get_my_coupons_by_phone(p_student_id bigint, p_phone text, p_passcode text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_eligible boolean;
begin
    if not public._phone_matches_student(p_student_id, p_phone) then
        return jsonb_build_object('status', 'bad_phone');
    end if;
    if not public._passcode_matches_student(p_student_id, p_passcode) then
        return jsonb_build_object('status', 'bad_passcode');
    end if;
    v_event := public._comp_current_event();
    if v_event.id is null then
        return jsonb_build_object('status', 'none');
    end if;
    v_eligible := public._comp_student_takes_part(v_event.id, p_student_id);
    return jsonb_build_object(
        'status', 'ok', 'max', 0,
        'eligible', v_eligible,
        'family_code', case when v_eligible then public._comp_family_code(v_event.id, p_student_id) else null end,
        'coupons', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'guest_name', c.guest_name, 'guest_surname', coalesce(c.guest_surname, ''),
                                'code', c.code, 'used', c.used_at is not null,
                                'seat', (select s.seat from public.comp_seats s where s.coupon_id = c.id)) order by c.id)
                             from public.comp_coupons c where c.event_id = v_event.id and c.student_id = p_student_id), '[]'::jsonb));
end;
$$;
grant execute on function public.get_my_coupons_by_phone(bigint, text, text) to anon;

-- add a guest WITH a seat (the seat is required). The old versions must not stay callable.
drop function if exists public.add_my_coupon_by_phone(bigint, text, text, text);
drop function if exists public.add_my_coupon_by_phone(bigint, text, text, text, text, text);

create or replace function public.add_my_coupon_by_phone(p_student_id bigint, p_phone text, p_passcode text, p_guest_name text, p_guest_surname text, p_seat text, p_guest_phone text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_name text := trim(coalesce(p_guest_name, ''));
    v_surname text := trim(coalesce(p_guest_surname, ''));
    v_gphone text := trim(coalesce(p_guest_phone, ''));
    v_seat text := upper(trim(coalesce(p_seat, '')));
    v_cap integer;
    v_coupon_id bigint;
begin
    if not public._phone_matches_student(p_student_id, p_phone) then
        return jsonb_build_object('status', 'bad_phone');
    end if;
    if not public._passcode_matches_student(p_student_id, p_passcode) then
        return jsonb_build_object('status', 'bad_passcode');
    end if;
    v_event := public._comp_current_event();
    if v_event.id is null then
        return jsonb_build_object('status', 'none');
    end if;
    if length(v_name) < 2 or length(v_name) > 40 then
        return jsonb_build_object('status', 'bad_name');
    end if;
    if length(v_surname) < 2 or length(v_surname) > 40 then
        return jsonb_build_object('status', 'bad_surname');
    end if;
    if v_seat = '' then
        return jsonb_build_object('status', 'seat_needed');
    end if;
    if not public._comp_guest_seat_ok(v_seat) then
        return jsonb_build_object('status', 'bad_seat');
    end if;
    if not public._comp_student_takes_part(v_event.id, p_student_id) then
        return jsonb_build_object('status', 'not_eligible');
    end if;
    -- seats for the GUESTS: comp_events.settings.capacity (218 = 278 minus the reserved rows and the rows kept for our students)
    v_cap := coalesce((v_event.settings ->> 'capacity')::integer, 218);
    if (select count(*) from public.comp_coupons c where c.event_id = v_event.id) >= v_cap then
        return jsonb_build_object('status', 'hall_full');
    end if;
    begin
        insert into public.comp_coupons (event_id, student_id, guest_name, guest_surname, guest_phone, code)
        values (v_event.id, p_student_id, v_name, v_surname, nullif(v_gphone, ''), public._comp_new_code())
        returning id into v_coupon_id;
        insert into public.comp_seats (event_id, seat, coupon_id) values (v_event.id, v_seat, v_coupon_id);
    exception when unique_violation then
        -- somebody else took the seat a moment ago: the guest insert above is rolled back with it
        return jsonb_build_object('status', 'seat_taken');
    end;
    return jsonb_build_object('status', 'ok');
end;
$$;
grant execute on function public.add_my_coupon_by_phone(bigint, text, text, text, text, text, text) to anon;

-- choose / change the seat of a guest that is already on the list (only before they came in)
create or replace function public.set_my_coupon_seat_by_phone(p_student_id bigint, p_phone text, p_passcode text, p_coupon_id bigint, p_seat text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_seat text := upper(trim(coalesce(p_seat, '')));
begin
    if not public._phone_matches_student(p_student_id, p_phone) then
        return jsonb_build_object('status', 'bad_phone');
    end if;
    if not public._passcode_matches_student(p_student_id, p_passcode) then
        return jsonb_build_object('status', 'bad_passcode');
    end if;
    v_event := public._comp_current_event();
    if v_event.id is null then
        return jsonb_build_object('status', 'none');
    end if;
    if not public._comp_guest_seat_ok(v_seat) then
        return jsonb_build_object('status', 'bad_seat');
    end if;
    if not exists (select 1 from public.comp_coupons c where c.id = p_coupon_id and c.event_id = v_event.id and c.student_id = p_student_id and c.used_at is null) then
        return jsonb_build_object('status', 'not_found');
    end if;
    begin
        delete from public.comp_seats where coupon_id = p_coupon_id;
        insert into public.comp_seats (event_id, seat, coupon_id) values (v_event.id, v_seat, p_coupon_id);
    exception when unique_violation then
        return jsonb_build_object('status', 'seat_taken');   -- the delete above is rolled back too: the old seat stays
    end;
    return jsonb_build_object('status', 'ok');
end;
$$;
grant execute on function public.set_my_coupon_seat_by_phone(bigint, text, text, bigint, text) to anon;
