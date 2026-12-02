-- Song length for the competition on Sunday 31 January 2027 (Teatro, Pontevico).
-- Coach, 2026-12-02:  solo 3:00 to 4:00, group 4:00 to 5:00, same for A and B, with a 15 second buffer at the start and at the end
-- of each range: solo 2:45 to 4:15 (165 - 255 s), group 3:45 to 5:15 (225 - 315 s).
-- Run once in the Supabase SQL editor. Safe to run again. The member app (upload check and the
-- "Length x to y" line) and the admin upload read the range from this function.
create or replace function public._comp_song_range(p_event public.comp_events, p_category text, p_kind text)
returns numeric[]
language sql
stable
as $$
    select case when p_kind = 'solo' then array[165, 255]::numeric[] else array[225, 315]::numeric[] end;
$$;

-- check: the solo range should now say 165 and 255, the group range 225 and 315
select public._comp_song_range(e, 'A', 'solo') as solo_range, public._comp_song_range(e, 'A', 'group') as group_range
from public.comp_events e order by created_at desc limit 1;
