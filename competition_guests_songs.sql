-- ============================================================================
-- COMPETITION 2026-12-02: (1) guests with full details, no limit, entry free for everyone
--                         (2) song details: song name, singer, label, for every song (also a mix of many songs)
-- Run once in the Supabase SQL editor, AFTER competition_coupons.sql and competition_parent.sql. Safe to re-run.
--
--  1. GUESTS (parents and others). Every student who takes part can add as many guests as they want. For each
--     guest: name and surname (the phone was dropped, the code is enough). Nobody pays at the door. Each guest gets a code and a
--     QR code of it (the door scans it). The Door screen shows how many guests came and how many are still to come.
--     218 seats for the GUESTS (278 minus the first 3 platea rows and rows K, V kept for our students) (comp_events.settings.capacity). Performers and helpers get no seat and are not counted: no more invitations after 250 guests.
--       comp_coupons.guest_surname, comp_coupons.guest_phone   (new columns)
--       get_my_coupons_by_phone / add_my_coupon_by_phone (6 arguments, no limit) / comp_door_coupon
--  2. SONG DETAILS, to be submitted later. A song can be a mix of many songs, so every song has a LIST of tracks;
--     each track has: song name, singer, label (the record company).
--       comp_song_tracks                    the tracks (admin reads them)
--       get_my_song_tracks_by_phone         the student's own solo song + the team's group song
--       set_my_song_tracks_by_phone         replace the whole list of one song (any team member for the group song)
-- ============================================================================

-- ===== 1. guests =============================================================
alter table public.comp_coupons add column if not exists guest_surname text;
alter table public.comp_coupons add column if not exists guest_phone text;

create or replace function public.get_my_coupons_by_phone(p_student_id bigint, p_phone text, p_passcode text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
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
    return jsonb_build_object(
        'status', 'ok', 'max', 0,    -- 0 = no limit
        'eligible', public._comp_student_takes_part(v_event.id, p_student_id),
        'coupons', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'guest_name', c.guest_name, 'guest_surname', coalesce(c.guest_surname, ''),
                                'guest_phone', coalesce(c.guest_phone, ''), 'code', c.code, 'used', c.used_at is not null) order by c.id)
                             from public.comp_coupons c where c.event_id = v_event.id and c.student_id = p_student_id), '[]'::jsonb));
end;
$$;
grant execute on function public.get_my_coupons_by_phone(bigint, text, text) to anon;

-- the old 4-argument version (name only, max 5) must not stay callable
drop function if exists public.add_my_coupon_by_phone(bigint, text, text, text);
drop function if exists public.add_my_coupon_by_phone(bigint, text, text, text, text, text);

create or replace function public.add_my_coupon_by_phone(p_student_id bigint, p_phone text, p_passcode text, p_guest_name text, p_guest_surname text, p_guest_phone text default null)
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
    v_cap integer;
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
    if not public._comp_student_takes_part(v_event.id, p_student_id) then
        return jsonb_build_object('status', 'not_eligible');
    end if;
    -- 218 seats for the GUESTS (278 minus the first 3 platea rows and rows K, V kept for our students) (comp_events.settings.capacity). Performers and helpers need no seat and are not counted.
    v_cap := coalesce((v_event.settings ->> 'capacity')::integer, 218);
    if (select count(*) from public.comp_coupons c where c.event_id = v_event.id) >= v_cap then
        return jsonb_build_object('status', 'hall_full');
    end if;
    insert into public.comp_coupons (event_id, student_id, guest_name, guest_surname, guest_phone, code)
    values (v_event.id, p_student_id, v_name, v_surname, nullif(v_gphone, ''), public._comp_new_code());
    return jsonb_build_object('status', 'ok');
end;
$$;
grant execute on function public.add_my_coupon_by_phone(bigint, text, text, text, text, text) to anon;

-- Door: the guest's full name (the parent name of the inviting student stays, from competition_parent.sql)
create or replace function public.comp_door_coupon(p_pin text, p_code text, p_use boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_gate text;
    v_c public.comp_coupons;
    v_student text;
    v_parent text;
    v_guest text;
begin
    v_event := public._comp_current_event();
    if v_event.id is null then
        return jsonb_build_object('status', 'bad_pin');
    end if;
    v_gate := public._comp_pin_gate(v_event.id, 'staff', p_pin);
    if v_gate <> 'ok' then
        return jsonb_build_object('status', v_gate);
    end if;
    select * into v_c from public.comp_coupons where event_id = v_event.id and code = upper(trim(coalesce(p_code, '')));
    if not found then
        return jsonb_build_object('status', 'not_found');
    end if;
    select name, parentname into v_student, v_parent from public.students where id = v_c.student_id;
    v_guest := trim(v_c.guest_name || ' ' || coalesce(v_c.guest_surname, ''));
    if v_c.used_at is not null then
        return jsonb_build_object('status', 'used', 'guest', v_guest, 'student', v_student, 'parent', v_parent, 'used_at', v_c.used_at);
    end if;
    if coalesce(p_use, false) then
        update public.comp_coupons set used_at = now() where id = v_c.id;
        insert into public.comp_live (event_id) values (v_event.id) on conflict (event_id) do nothing;
        update public.comp_live set door_coupons = door_coupons + 1, updated_at = now() where event_id = v_event.id;
        return jsonb_build_object('status', 'ok', 'let_in', true, 'guest', v_guest, 'student', v_student, 'parent', v_parent);
    end if;
    return jsonb_build_object('status', 'ok', 'let_in', false, 'guest', v_guest, 'student', v_student, 'parent', v_parent);
end;
$$;
grant execute on function public.comp_door_coupon(text, text, boolean) to anon;

-- The Door / Anchor / Judge screens get the guest counts too (how many invited, how many came in)
create or replace function public.comp_screen_state(p_role text, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_judge integer;
    v_gate  text;
begin
    v_event := public._comp_current_event();
    if v_event.id is null then
        return jsonb_build_object('status', 'none');
    end if;
    v_gate := public._comp_pin_gate(v_event.id, p_role, p_pin);
    if v_gate <> 'ok' then
        return jsonb_build_object('status', v_gate);
    end if;
    v_judge := case p_role when 'judge1' then 1 when 'judge2' then 2 when 'judge3' then 3 else null end;

    return jsonb_build_object(
        'status', 'ok',
        'now', now(),
        'guests', jsonb_build_object('invited', (select count(*) from public.comp_coupons c where c.event_id = v_event.id),
                                     'came', (select count(*) from public.comp_coupons c where c.event_id = v_event.id and c.used_at is not null),
                                     'capacity', coalesce((v_event.settings ->> 'capacity')::integer, 218),
                                     'participants', (select count(*) from public.comp_entries e where e.event_id = v_event.id and not e.withdrawn and (e.do_solo or e.do_group or e.do_activity or e.do_volunteer))),
        'event', jsonb_build_object('id', v_event.id, 'title', v_event.title, 'status', v_event.status, 'settings', v_event.settings),
        'walkins', case when p_role = 'staff' then coalesce((select jsonb_agg(jsonb_build_object('id', w.id, 'name', trim(w.name || ' ' || w.surname), 'for', w.for_name, 'at', w.created_at) order by w.id)
                                      from public.comp_walkins w where w.event_id = v_event.id), '[]'::jsonb) else null end,
        'participants', case when p_role = 'staff' then coalesce((select jsonb_agg(x.name order by x.name) from (select distinct st.name from public.comp_entries e join public.students st on st.id = e.student_id
                                    where e.event_id = v_event.id and not e.withdrawn and (e.do_solo or e.do_group or e.do_activity or e.do_volunteer)) x), '[]'::jsonb) else null end,
        'judge_name', (select judge_name from public.comp_pins where event_id = v_event.id and role = p_role),
        'live', (select to_jsonb(l) - 'event_id' from public.comp_live l where l.event_id = v_event.id),
        'teams', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'category', t.category,
                    'song_path', t.group_song_path, 'song_seconds', t.group_song_seconds) order by t.sort_order)
                 from public.comp_teams t where t.event_id = v_event.id), '[]'::jsonb),
        'slots', coalesce((select jsonb_agg(jsonb_build_object(
                    'id', sl.id, 'position', sl.position, 'code', sl.code, 'category', sl.category, 'kind', sl.kind,
                    'status', sl.status, 'label', sl.label, 'minutes', sl.minutes, 'team_id', coalesce(sl.team_id, e.team_id),
                    'name', s.name,
                    'parent', case when p_role = 'anchor' then s.parentname else null end,
                    'age', case when p_role = 'anchor' then s.age else null end,
                    'song_path', case when sl.kind = 'solo' then e.solo_song_path else t.group_song_path end,
                    'song_seconds', case when sl.kind = 'solo' then e.solo_song_seconds else t.group_song_seconds end
                 ) order by sl.position)
                 from public.comp_slots sl
                 left join public.comp_entries e on e.id = sl.entry_id
                 left join public.students s on s.id = e.student_id
                 left join public.comp_teams t on t.id = sl.team_id
                 where sl.event_id = v_event.id), '[]'::jsonb),
        'my_scores', case when v_judge is null then null else coalesce((
                 select jsonb_object_agg(sc.slot_id::text, sc.criteria)
                 from public.comp_scores sc where sc.event_id = v_event.id and sc.judge = v_judge), '{}'::jsonb) end,
        'my_submitted', case when v_judge is null then null else coalesce((
                 select jsonb_agg(sc.slot_id)
                 from public.comp_scores sc where sc.event_id = v_event.id and sc.judge = v_judge and sc.submitted), '[]'::jsonb) end
    );
end;
$$;
grant execute on function public.comp_screen_state(text, text) to anon;

-- ===== 1b. UNKNOWN GUESTS AT THE DOOR: always write their name before letting them in ===============================
-- A person without a QR code is added by name and surname first; the door counter "other guests" follows this list.
create table if not exists public.comp_walkins (
    id          bigint generated by default as identity primary key,
    event_id    bigint not null references public.comp_events(id) on delete cascade,
    name        text not null,
    surname     text not null,
    for_name    text not null default '',   -- the participant (or the inviter) this guest comes for, as typed or chosen
    for_student_id bigint references public.students(id),
    created_at  timestamptz not null default now()
);
alter table public.comp_walkins add column if not exists for_name text not null default '';
alter table public.comp_walkins add column if not exists for_student_id bigint references public.students(id);
alter table public.comp_walkins enable row level security;
drop policy if exists "admin_only" on public.comp_walkins;
create policy "admin_only" on public.comp_walkins for all to authenticated
    using (lower(auth.jwt() ->> 'email') = 'bhangrasway@gmail.com')
    with check (lower(auth.jwt() ->> 'email') = 'bhangrasway@gmail.com');

-- Door (staff PIN): add an unknown guest. Name, surname AND the participant / inviter name are always needed.
-- {status:'ok'|'bad_name'|'bad_for'|'bad_pin'|'too_many'}
drop function if exists public.comp_door_walkin(text, text, text);
create or replace function public.comp_door_walkin(p_pin text, p_name text, p_surname text, p_for text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_gate text;
    v_name text := trim(coalesce(p_name, ''));
    v_surname text := trim(coalesce(p_surname, ''));
    v_for text := trim(coalesce(p_for, ''));
    v_sid bigint;
begin
    v_event := public._comp_current_event();
    if v_event.id is null then return jsonb_build_object('status', 'bad_pin'); end if;
    v_gate := public._comp_pin_gate(v_event.id, 'staff', p_pin);
    if v_gate <> 'ok' then return jsonb_build_object('status', v_gate); end if;
    if length(v_name) < 2 or length(v_name) > 40 or length(v_surname) < 2 or length(v_surname) > 40 then
        return jsonb_build_object('status', 'bad_name');
    end if;
    if length(v_for) < 2 or length(v_for) > 80 then
        return jsonb_build_object('status', 'bad_for');
    end if;
    -- link it to the student when the name matches one of the registered people
    select s.id into v_sid from public.comp_entries e join public.students s on s.id = e.student_id
     where e.event_id = v_event.id and not e.withdrawn and lower(s.name) = lower(v_for) limit 1;
    insert into public.comp_walkins (event_id, name, surname, for_name, for_student_id) values (v_event.id, v_name, v_surname, v_for, v_sid);
    insert into public.comp_live (event_id) values (v_event.id) on conflict (event_id) do nothing;
    update public.comp_live set door_cash = (select count(*) from public.comp_walkins where event_id = v_event.id), updated_at = now() where event_id = v_event.id;
    return jsonb_build_object('status', 'ok');
end;
$$;
grant execute on function public.comp_door_walkin(text, text, text, text) to anon;

-- Door: remove one by mistake. {status:'ok'}
create or replace function public.comp_door_walkin_remove(p_pin text, p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_gate text;
begin
    v_event := public._comp_current_event();
    if v_event.id is null then return jsonb_build_object('status', 'bad_pin'); end if;
    v_gate := public._comp_pin_gate(v_event.id, 'staff', p_pin);
    if v_gate <> 'ok' then return jsonb_build_object('status', v_gate); end if;
    delete from public.comp_walkins where id = p_id and event_id = v_event.id;
    update public.comp_live set door_cash = (select count(*) from public.comp_walkins where event_id = v_event.id), updated_at = now() where event_id = v_event.id;
    return jsonb_build_object('status', 'ok');
end;
$$;
grant execute on function public.comp_door_walkin_remove(text, bigint) to anon;

-- ===== 2. song details =======================================================
create table if not exists public.comp_song_tracks (
    id          bigint generated by default as identity primary key,
    event_id    bigint not null references public.comp_events(id) on delete cascade,
    kind        text not null check (kind in ('solo', 'group')),
    entry_id    bigint references public.comp_entries(id) on delete cascade,   -- solo song: the dancer's entry
    team_id     bigint references public.comp_teams(id) on delete cascade,     -- group song: the team
    position    integer not null default 1,
    title       text not null,    -- song name
    singer      text not null,
    label       text not null,    -- record company
    part        text,             -- optional: which part of the audio, e.g. '0:00 - 1:30'
    updated_by  bigint,           -- student who typed it
    updated_at  timestamptz not null default now()
);
alter table public.comp_song_tracks add column if not exists part text;
create index if not exists comp_song_tracks_idx on public.comp_song_tracks(event_id, kind, entry_id, team_id);

alter table public.comp_song_tracks enable row level security;
drop policy if exists "admin_only" on public.comp_song_tracks;
create policy "admin_only" on public.comp_song_tracks for all to authenticated
    using (lower(auth.jwt() ->> 'email') = 'bhangrasway@gmail.com')
    with check (lower(auth.jwt() ->> 'email') = 'bhangrasway@gmail.com');

-- {status:'ok', solo:[{title,singer,label}], group:[...], has_solo, has_group}
create or replace function public.get_my_song_tracks_by_phone(p_student_id bigint, p_phone text, p_passcode text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_entry public.comp_entries;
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
    select * into v_entry from public.comp_entries
     where event_id = v_event.id and student_id = p_student_id and not withdrawn;
    if not found then
        return jsonb_build_object('status', 'ok', 'solo', '[]'::jsonb, 'group', '[]'::jsonb);
    end if;
    return jsonb_build_object(
        'status', 'ok',
        'solo', case when v_entry.do_solo then coalesce((select jsonb_agg(jsonb_build_object('title', t.title, 'singer', t.singer, 'label', t.label, 'part', coalesce(t.part, '')) order by t.position, t.id)
                         from public.comp_song_tracks t where t.event_id = v_event.id and t.kind = 'solo' and t.entry_id = v_entry.id), '[]'::jsonb) else '[]'::jsonb end,
        'group', case when v_entry.do_group and v_entry.team_id is not null then coalesce((select jsonb_agg(jsonb_build_object('title', t.title, 'singer', t.singer, 'label', t.label, 'part', coalesce(t.part, '')) order by t.position, t.id)
                         from public.comp_song_tracks t where t.event_id = v_event.id and t.kind = 'group' and t.team_id = v_entry.team_id), '[]'::jsonb) else '[]'::jsonb end);
end;
$$;
grant execute on function public.get_my_song_tracks_by_phone(bigint, text, text) to anon;

-- Replaces the whole list of one song. p_kind 'solo' (my own) or 'group' (my team's; any member, the last save wins).
-- p_tracks: [{"title":"...", "singer":"..." (several singers: separated by commas), "label":"...", "part":"0:00 - 1:30" (optional)}, ...]  (1 to 12 songs)
-- {status:'ok'|'bad_tracks'|'no_song'|'bad_kind'|...}
create or replace function public.set_my_song_tracks_by_phone(p_student_id bigint, p_phone text, p_passcode text, p_kind text, p_tracks jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_entry public.comp_entries;
    v_track jsonb;
    v_n integer := 0;
    v_title text; v_singer text; v_label text;
begin
    if not public._phone_matches_student(p_student_id, p_phone) then
        return jsonb_build_object('status', 'bad_phone');
    end if;
    if not public._passcode_matches_student(p_student_id, p_passcode) then
        return jsonb_build_object('status', 'bad_passcode');
    end if;
    if p_kind not in ('solo', 'group') then
        return jsonb_build_object('status', 'bad_kind');
    end if;
    v_event := public._comp_current_event();
    if v_event.id is null then
        return jsonb_build_object('status', 'none');
    end if;
    select * into v_entry from public.comp_entries
     where event_id = v_event.id and student_id = p_student_id and not withdrawn;
    if not found or (p_kind = 'solo' and not v_entry.do_solo) or (p_kind = 'group' and (not v_entry.do_group or v_entry.team_id is null)) then
        return jsonb_build_object('status', 'no_song');
    end if;
    if jsonb_typeof(p_tracks) <> 'array' or jsonb_array_length(p_tracks) < 1 or jsonb_array_length(p_tracks) > 12 then
        return jsonb_build_object('status', 'bad_tracks');
    end if;
    -- validate first, then replace
    for v_track in select * from jsonb_array_elements(p_tracks) loop
        v_title := trim(coalesce(v_track ->> 'title', ''));
        v_singer := trim(coalesce(v_track ->> 'singer', ''));
        v_label := trim(coalesce(v_track ->> 'label', ''));
        if length(v_title) < 1 or length(v_singer) < 1 or length(v_label) < 1 or length(v_title) > 100 or length(v_singer) > 200 or length(v_label) > 100 or length(trim(coalesce(v_track ->> 'part', ''))) > 60 then
            return jsonb_build_object('status', 'bad_tracks');
        end if;
    end loop;
    if p_kind = 'solo' then
        delete from public.comp_song_tracks where event_id = v_event.id and kind = 'solo' and entry_id = v_entry.id;
    else
        delete from public.comp_song_tracks where event_id = v_event.id and kind = 'group' and team_id = v_entry.team_id;
    end if;
    for v_track in select * from jsonb_array_elements(p_tracks) loop
        v_n := v_n + 1;
        insert into public.comp_song_tracks (event_id, kind, entry_id, team_id, position, title, singer, label, part, updated_by)
        values (v_event.id, p_kind, case when p_kind = 'solo' then v_entry.id end, case when p_kind = 'group' then v_entry.team_id end, v_n,
                trim(v_track ->> 'title'), trim(v_track ->> 'singer'), trim(v_track ->> 'label'), nullif(trim(coalesce(v_track ->> 'part', '')), ''), p_student_id);
    end loop;
    return jsonb_build_object('status', 'ok', 'count', v_n);
end;
$$;
grant execute on function public.set_my_song_tracks_by_phone(bigint, text, text, text, jsonb) to anon;

-- ===== 3. ONE QR CODE FOR THE WHOLE FAMILY (coach, 2026-12-02) =====================================================
-- The student gets ONE family code (and its QR) and sends it to the relatives; nobody gets a ticket each.
-- At the door the staff scans it and sees ALL the guests the student added; each one is ticked when they come in,
-- and the ones who arrive later are ticked later (same QR again). The per-guest codes in comp_coupons stay only for
-- the old data; the app no longer shows them.
create table if not exists public.comp_families (
    id          bigint generated by default as identity primary key,
    event_id    bigint not null references public.comp_events(id) on delete cascade,
    student_id  bigint not null references public.students(id),
    code        text not null unique,
    created_at  timestamptz not null default now(),
    unique (event_id, student_id)
);
alter table public.comp_families enable row level security;
drop policy if exists "admin_only" on public.comp_families;
create policy "admin_only" on public.comp_families for all to authenticated
    using (lower(auth.jwt() ->> 'email') = 'bhangrasway@gmail.com')
    with check (lower(auth.jwt() ->> 'email') = 'bhangrasway@gmail.com');

-- the family code of a student: the one that exists, or a new one (no look-alike characters)
create or replace function public._comp_family_code(p_event_id bigint, p_student_id bigint)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_code text;
    chars text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    i int;
begin
    select code into v_code from public.comp_families where event_id = p_event_id and student_id = p_student_id;
    if v_code is not null then return v_code; end if;
    loop
        v_code := '';
        for i in 1..6 loop v_code := v_code || substr(chars, 1 + floor(random() * 32)::int, 1); end loop;
        exit when not exists (select 1 from public.comp_families where code = v_code) and not exists (select 1 from public.comp_coupons where code = v_code);
    end loop;
    insert into public.comp_families (event_id, student_id, code) values (p_event_id, p_student_id, v_code)
    on conflict (event_id, student_id) do nothing;
    select code into v_code from public.comp_families where event_id = p_event_id and student_id = p_student_id;
    return v_code;
end;
$$;
revoke execute on function public._comp_family_code(bigint, bigint) from public, anon;

-- my guests + my family code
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
                                'code', c.code, 'used', c.used_at is not null) order by c.id)
                             from public.comp_coupons c where c.event_id = v_event.id and c.student_id = p_student_id), '[]'::jsonb));
end;
$$;
grant execute on function public.get_my_coupons_by_phone(bigint, text, text) to anon;

-- Door (staff PIN): a family code (or an old single-guest code) -> the student, the parent and ALL the guests, each with "in or not"
-- {status:'ok'|'not_found'|'bad_pin'|'too_many', student, parent, family_code, guests:[{id, name, in:boolean}]}
create or replace function public.comp_door_family(p_pin text, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_gate text;
    v_code text := upper(trim(coalesce(p_code, '')));
    v_student_id bigint;
    v_only bigint;
begin
    v_event := public._comp_current_event();
    if v_event.id is null then
        return jsonb_build_object('status', 'bad_pin');
    end if;
    v_gate := public._comp_pin_gate(v_event.id, 'staff', p_pin);
    if v_gate <> 'ok' then
        return jsonb_build_object('status', v_gate);
    end if;
    select student_id into v_student_id from public.comp_families where event_id = v_event.id and code = v_code;
    if v_student_id is null then
        -- an old single-guest code: show just that guest
        select student_id, id into v_student_id, v_only from public.comp_coupons where event_id = v_event.id and code = v_code;
    end if;
    if v_student_id is null then
        return jsonb_build_object('status', 'not_found');
    end if;
    return jsonb_build_object(
        'status', 'ok', 'family_code', v_code,
        'student', (select name from public.students where id = v_student_id),
        'parent', (select parentname from public.students where id = v_student_id),
        'guests', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'name', trim(c.guest_name || ' ' || coalesce(c.guest_surname, '')), 'in', c.used_at is not null) order by c.id)
                            from public.comp_coupons c where c.event_id = v_event.id and c.student_id = v_student_id and (v_only is null or c.id = v_only)), '[]'::jsonb));
end;
$$;
grant execute on function public.comp_door_family(text, text) to anon;

-- Door: tick (or untick) one guest. {status:'ok', in:boolean}
create or replace function public.comp_door_guest_in(p_pin text, p_guest_id bigint, p_in boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    v_event public.comp_events;
    v_gate text;
    v_c public.comp_coupons;
begin
    v_event := public._comp_current_event();
    if v_event.id is null then
        return jsonb_build_object('status', 'bad_pin');
    end if;
    v_gate := public._comp_pin_gate(v_event.id, 'staff', p_pin);
    if v_gate <> 'ok' then
        return jsonb_build_object('status', v_gate);
    end if;
    select * into v_c from public.comp_coupons where id = p_guest_id and event_id = v_event.id;
    if not found then
        return jsonb_build_object('status', 'not_found');
    end if;
    if coalesce(p_in, true) and v_c.used_at is null then
        update public.comp_coupons set used_at = now() where id = v_c.id;
    elsif not coalesce(p_in, true) and v_c.used_at is not null then
        update public.comp_coupons set used_at = null where id = v_c.id;
    end if;
    -- the counter on the Door / Control screens follows the real number of guests ticked
    insert into public.comp_live (event_id) values (v_event.id) on conflict (event_id) do nothing;
    update public.comp_live set door_coupons = (select count(*) from public.comp_coupons where event_id = v_event.id and used_at is not null), updated_at = now() where event_id = v_event.id;
    return jsonb_build_object('status', 'ok', 'in', coalesce(p_in, true));
end;
$$;
grant execute on function public.comp_door_guest_in(text, bigint, boolean) to anon;
