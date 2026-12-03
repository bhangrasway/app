-- ============================================================================
-- ONE-OFF: give the guests that have NO seat yet a seat, one family (= one student) together.
-- Run once in the Supabase SQL editor, AFTER competition_seats.sql. Nothing else is touched.
--
--   family 1 (the student whose first guest was added first)  -> D-1, D-2, D-3
--   family 2                                                  -> P-1, P-2, P-3
--   family 3                                                  -> D-4, D-5, D-6
--
-- Inside a family the guests get the seats in the order they were added. A family is a student with guests that have no seat.
-- It STOPS (nothing is saved) if: there are more families than blocks below, a family has more guests than seats in its block,
-- or a seat is already taken. Change the blocks below if you want other seats.
-- ============================================================================
do $$
declare
    v_event public.comp_events;
    v_blocks text[][] := array[
        array['D-1','D-2','D-3'],
        array['P-1','P-2','P-3'],
        array['D-4','D-5','D-6']
    ];
    v_fam record;
    v_i int := 0;
    v_j int;
    v_c record;
begin
    v_event := public._comp_current_event();
    if v_event.id is null then raise exception 'No competition event found'; end if;

    for v_fam in
        select c.student_id, min(c.id) as first_id, count(*) as n
        from public.comp_coupons c
        where c.event_id = v_event.id
          and not exists (select 1 from public.comp_seats s where s.coupon_id = c.id)
        group by c.student_id
        order by min(c.id)
    loop
        v_i := v_i + 1;
        if v_i > array_length(v_blocks, 1) then
            raise exception 'More families without a seat than blocks (family % has no block). Add a block above.', v_i;
        end if;
        if v_fam.n > array_length(v_blocks, 2) then
            raise exception 'Family % (student %) has % guests but its block has only % seats.', v_i, v_fam.student_id, v_fam.n, array_length(v_blocks, 2);
        end if;
        v_j := 0;
        for v_c in
            select c.id from public.comp_coupons c
            where c.event_id = v_event.id and c.student_id = v_fam.student_id
              and not exists (select 1 from public.comp_seats s where s.coupon_id = c.id)
            order by c.id
        loop
            v_j := v_j + 1;
            insert into public.comp_seats (event_id, seat, coupon_id) values (v_event.id, v_blocks[v_i][v_j], v_c.id);   -- a taken seat stops everything (unique)
        end loop;
    end loop;
end $$;

-- What was given (check it): family, guest, seat
select s.seat, trim(c.guest_name || ' ' || coalesce(c.guest_surname, '')) as guest, c.student_id
from public.comp_seats s join public.comp_coupons c on c.id = s.coupon_id
order by s.seat;
