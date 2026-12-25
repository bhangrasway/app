-- Competition: students download their own certificates in the member app.
--
-- Control > Certificates > "Publish the certificates to the members" makes one PDF per student
-- (uploaded to the public comp-songs bucket under certs/<event>/<entry>-<random>.pdf) and stores
-- the list in comp_events.settings.certificates = { published_at, files: { "<entry id>": "<path>" } }.
-- This function gives a student only THEIR own path (phone + passcode checked, like the other
-- member functions). Nothing else is exposed. Safe to re-run.

create or replace function public.get_my_certificate_by_phone(p_student_id bigint, p_phone text, p_passcode text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_entry public.comp_entries;
    v_path  text;
begin
    if not public._phone_matches_student(p_student_id, p_phone) then
        return jsonb_build_object('status', 'bad_phone');
    end if;
    if not public._passcode_matches_student(p_student_id, p_passcode) then
        return jsonb_build_object('status', 'bad_passcode');
    end if;
    -- the newest event, even when it is already marked finished (students download after the show)
    select * into v_event from public.comp_events order by created_at desc limit 1;
    if v_event.id is null then
        return jsonb_build_object('status', 'none');
    end if;
    select * into v_entry from public.comp_entries
     where event_id = v_event.id and student_id = p_student_id and not coalesce(withdrawn, false)
     order by id desc limit 1;
    if v_entry.id is null then
        return jsonb_build_object('status', 'none');
    end if;
    v_path := v_event.settings -> 'certificates' -> 'files' ->> v_entry.id::text;
    if v_path is null then
        return jsonb_build_object('status', 'none');
    end if;
    return jsonb_build_object('status', 'ok', 'path', v_path);
end;
$$;
grant execute on function public.get_my_certificate_by_phone(bigint, text, text) to anon;
