-- ===== Judges can change a score at ANY time (coach, 2026-12-02) =====
-- Before: a judge could only score the performance on stage; after the coach pressed Next it was locked.
-- Now: a judge can save a score for the performance on stage AND for every performance that is already done,
-- without asking the coach, as many times as they want. Waiting (not yet danced) and disqualified ones stay closed.
-- Run once in the Supabase SQL editor. Safe to run again. (Needs the earlier competition*.sql files.)

create or replace function public.comp_judge_save(p_role text, p_pin text, p_slot_id bigint, p_criteria jsonb, p_submitted boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_judge integer;
    v_live  public.comp_live;
    v_slot  public.comp_slots;
    v_gate  text;
    v_need  text[];
    k text; v numeric;
begin
    v_event := public._comp_current_event();
    if v_event.id is null then
        return jsonb_build_object('status', 'bad_pin');
    end if;
    v_judge := case p_role when 'judge1' then 1 when 'judge2' then 2 when 'judge3' then 3 else null end;
    if v_judge is null then
        return jsonb_build_object('status', 'bad_pin');
    end if;
    v_gate := public._comp_pin_gate(v_event.id, p_role, p_pin);
    if v_gate <> 'ok' then
        return jsonb_build_object('status', v_gate);
    end if;
    select * into v_slot from public.comp_slots where id = p_slot_id and event_id = v_event.id;
    if not found then
        return jsonb_build_object('status', 'no_scores');
    end if;
    select * into v_live from public.comp_live where event_id = v_event.id;
    -- on stage now, or already performed: open. Not danced yet or disqualified: closed.
    if v_slot.status = 'disqualified' or (v_live.current_slot_id is distinct from p_slot_id and v_slot.status <> 'done') then
        return jsonb_build_object('status', 'locked');
    end if;
    if v_slot.kind = 'solo' then
        v_need := array['energy', 'technique', 'rhythm', 'expression'];   -- no costume in the solo
    elsif v_slot.kind = 'group' then
        v_need := array['sync', 'formations', 'energy', 'technique', 'costume'];
    else
        return jsonb_build_object('status', 'no_scores');   -- break / kids show
    end if;
    for k, v in select key, value::numeric from jsonb_each_text(p_criteria) loop
        if not (k = any(v_need)) or v < 1 or v > 10 or (v * 2) <> floor(v * 2) then
            return jsonb_build_object('status', 'bad_score');
        end if;
    end loop;
    if p_submitted and exists (select 1 from unnest(v_need) c where not (p_criteria ? c)) then
        return jsonb_build_object('status', 'incomplete');
    end if;
    insert into public.comp_scores (event_id, slot_id, judge, criteria, submitted, updated_at)
    values (v_event.id, p_slot_id, v_judge, p_criteria, coalesce(p_submitted, false), now())
    on conflict (slot_id, judge) do update
        set criteria = excluded.criteria, submitted = excluded.submitted, updated_at = now();
    return jsonb_build_object('status', 'ok');
end;
$$;
grant execute on function public.comp_judge_save(text, text, bigint, jsonb, boolean) to anon;
