// ===== Bhangra Competition (competition.sql) — admin panel =====
// Lives at the top of the Performances tab. Registrations come from
// member.html (register_competition_by_phone) or are added here by hand.
// Flow: check categories → Make teams → move dancers by hand → Lock teams
// (charges the fee as an 'extra_charge' row, like the Charge students tool).
//
// Uses admin.html globals: supabaseClient, students, locations,
// v2CreditTransactions, recomputeV2Balance, escapeHtml, getBatchDisplayLabel,
// isStudentActive, renderStudentsList, renderPaymentsList.

// ---------- pure helpers (also loaded by the Node tests) ----------
const COMP_TEAM_SIZE = 6;

// An entry has three independent ticks: solo, group, extra activity.
// kind stays 'compete' when solo or group is ticked, else 'kids_show' (old column).
function compKindFor(solo, group) { return solo || group ? 'compete' : 'kids_show'; }
// The fee is one per person (€20), however many things are ticked. Free under 9.
// Someone who ONLY does the extra activity is not charged by the app: the coach
// marks them Paid / Not paid by hand.
function compNeedsFee(entry, student) {
    if (entry.withdrawn || !(entry.do_solo || entry.do_group)) return false;
    const age = Number(student && student.age);
    return !(Number.isFinite(age) && age > 0 && age < 9);
}
// (old counter, no longer used by the screens) Trophies per person; see computeTrophies in comp-score.js for the real rule.
function compTrophyCount({ people, soloWins, groupWins }) {
    const winnerPeople = new Set([...soloWins.map((w) => w.person), ...groupWins.map((w) => w.person)]);
    const big = soloWins.length + groupWins.length;
    return { people: people.length, big, small: people.filter((p) => !winnerPeople.has(p)).length, winners: winnerPeople.size };
}

// A = Advance + Intermediate, B = Beginners. Only a default: the coach
// changes any dancer's category in the list.
function compDefaultCategory(batchName) {
    return /advan|avanz|interm/i.test(String(batchName || '')) ? 'A' : 'B';
}
// Strength used to spread levels evenly: advanced > intermediate > beginner,
// then older first.
function compStrength(s) {
    const b = String(s.batch || '');
    const level = /advan|avanz/i.test(b) ? 2 : /interm/i.test(b) ? 1 : 0;
    return level * 100 + (Number(s.age) || 0);
}
function compPhoneDigits(p) { return String(p || '').replace(/\D/g, '').slice(-9); }
// Splits dancers into balanced teams of about COMP_TEAM_SIZE. Strongest
// first, each dancer goes to the team with the fewest dancers of the same
// level so far (then the smallest, then the weakest), so every team gets
// the same mix of levels. (Brothers and sisters may be in the same team.)
function compMakeTeams(dancers, teamSize) {
    const size = teamSize || COMP_TEAM_SIZE;
    const n = Math.max(1, Math.round(dancers.length / size));
    const teams = Array.from({ length: n }, () => []);
    const sorted = [...dancers].sort((a, b) => compStrength(b) - compStrength(a) || String(a.name).localeCompare(String(b.name)));
    const cap = Math.ceil(dancers.length / n);
    const level = (d) => Math.floor(compStrength(d) / 100);
    const sum = (t) => t.reduce((x, m) => x + compStrength(m), 0);
    sorted.forEach((d) => {
        const lv = level(d);
        const rank = teams.map((t, k) => k).sort((x, y) =>
            teams[x].filter((m) => level(m) === lv).length - teams[y].filter((m) => level(m) === lv).length
            || teams[x].length - teams[y].length
            || sum(teams[x]) - sum(teams[y]) || x - y);
        const pick = rank.find((k) => teams[k].length < cap) ?? rank[0];
        teams[pick].push(d);
    });
    return teams;
}

if (typeof module !== 'undefined') {
    module.exports = { compDefaultCategory, compStrength, compMakeTeams, compKindFor, compNeedsFee, compTrophyCount };
}

// ---------- admin panel ----------
let compEvent = null;
let compTeams = [];
let compEntries = [];
let compBusy = false;
let compPins = null;
let compCoupons = null;   // null = competition_coupons.sql not run yet
let compWalkins = [];     // unknown guests written at the door
let compFamilies = [];    // one QR code per student (competition_guests_songs.sql)
let compTracks = null;    // song details (competition_guests_songs.sql); null = not run yet
let compSeats = null;     // seat map assignments (competition_seats.sql); null = not run yet

function compStudent(id) { return (typeof students !== 'undefined' ? students : []).find((s) => s.id === id); }
function compLocationName(id) {
    const l = (typeof locations !== 'undefined' ? locations : []).find((x) => x.id === id);
    return l ? l.name : '';
}
function compIsCremona(locationId) {
    const name = compLocationName(locationId);
    return !name || /cremona/i.test(name);
}
function compActiveEntries() { return compEntries.filter((e) => !e.withdrawn); }

async function loadCompetitionAdmin() {
    const box = document.getElementById('compAdmin');
    if (!box) return;
    const { data: ev, error } = await supabaseClient.from('comp_events').select('*')
        .neq('status', 'finished').order('created_at', { ascending: false }).limit(1);
    if (error) {
        console.error('comp_events load failed (has competition.sql been run?):', error);
        box.innerHTML = `<p style="color:var(--ink-faint); font-size:0.88em;">Competition: run <b>competition.sql</b> in Supabase first.</p>`;
        return;
    }
    compEvent = (ev || [])[0] || null;
    if (!compEvent) { box.innerHTML = ''; return; }
    const [t, e] = await Promise.all([
        supabaseClient.from('comp_teams').select('*').eq('event_id', compEvent.id).order('category').order('sort_order'),
        supabaseClient.from('comp_entries').select('*').eq('event_id', compEvent.id).order('created_at')
    ]);
    if (t.error || e.error) { console.error('comp load failed:', t.error || e.error); return; }
    compTeams = t.data || [];
    compEntries = e.data || [];
    const p = await supabaseClient.from('comp_pins').select('*').eq('event_id', compEvent.id);
    compPins = p.error ? null : (p.data || []);   // null = competition_live.sql not run yet
    const cp = await supabaseClient.from('comp_coupons').select('*').eq('event_id', compEvent.id).order('id');
    compCoupons = cp.error ? null : (cp.data || []);
    const wk = await supabaseClient.from('comp_walkins').select('*').eq('event_id', compEvent.id).order('id');
    compWalkins = wk.error ? [] : (wk.data || []);
    const fm = await supabaseClient.from('comp_families').select('*').eq('event_id', compEvent.id);
    compFamilies = fm.error ? [] : (fm.data || []);
    const tk = await supabaseClient.from('comp_song_tracks').select('*').eq('event_id', compEvent.id).order('position').order('id');
    compTracks = tk.error ? null : (tk.data || []);
    const st = await supabaseClient.from('comp_seats').select('*').eq('event_id', compEvent.id);
    compSeats = st.error ? null : (st.data || []);
    renderCompetitionAdmin();
}

function compStatusLabel(status) {
    return { registration: 'Registration open', locked: 'Teams locked', live: 'Live', finished: 'Finished' }[status] || status;
}
function compFmtDate(d) { if (!d) return '—'; const [y, m, day] = String(d).slice(0, 10).split('-'); return `${day}/${m}/${y}`; }

// Volunteer jobs (keys match the database and the student app)
const COMP_VOL_ROLES = { backstage: 'Backstage', music: 'Music', stage: 'On stage', mic: 'On the mic' };
function compRolesText(e) { return (e.volunteer_roles || []).map((r) => COMP_VOL_ROLES[r] || r).join(', '); }
function compVolunteers() { return compActiveEntries().filter((x) => x.do_volunteer); }
// People who take part in something (volunteer-only people are not participants: no fee, no trophy)
function compParticipants() { return compActiveEntries().filter((x) => x.do_solo || x.do_group || x.do_activity); }
function compSolos() { return compActiveEntries().filter((x) => x.do_solo); }
function compGroupers() { return compActiveEntries().filter((x) => x.do_group); }
function compActivities() { return compActiveEntries().filter((x) => x.do_activity); }
// Volunteers who do nothing else (no solo, group or extra): they get the thank-you shield. A volunteer who also dances or does the extra activity has a trophy already.
function compHelpersOnly() { return compActiveEntries().filter((x) => x.do_volunteer && !x.do_solo && !x.do_group && !x.do_activity); }
function compIsActivityOnly(x) { return x.do_activity && !x.do_solo && !x.do_group; }

// How many trophies to buy: one per person, winners get a big one.
// New beginners who will join but are not registered yet: they get the medium trophy too (comp_events.settings.shopping.new_beginners, 5 until changed)
function compNewBeginners() { const v = Number(compShopping().new_beginners); return Number.isFinite(v) && compShopping().new_beginners !== undefined ? Math.max(0, v) : 5; }
function compTrophyEstimate() {
    const people = compParticipants();
    // A guess from the teams you made. Any team of a category can come 1st, 2nd or 3rd, so for each place I count
    // one solo winner (solo is ONE competition for everybody, no category) + an average-sized team of each category (rounded up). One extra largest trophy is
    // added in case a winning team has one dancer more.
    const tiers = [0, 0, 0];
    const teamsInfo = {};
    const parts = {};
    const sure = { tiers: [0, 0, 0], participant: 0 };
    let maxWinners = Math.min(compSolos().length, 3);
    const soloCount = compSolos().length;
    for (let i = 0; i < 3; i++) { tiers[i] += soloCount > i ? 1 : 0; sure.tiers[i] += soloCount > i ? 1 : 0; }
    ['A', 'B'].forEach((cat) => {
        const sizes = compTeams.filter((t) => t.category === cat)
            .map((t) => compGroupers().filter((x) => x.team_id === t.id).length).filter((n) => n > 0).sort((p, q) => q - p);
        teamsInfo[cat] = sizes;
        const avg = sizes.length ? Math.ceil(sizes.reduce((p, q) => p + q, 0) / sizes.length) : 0;
        parts[cat] = { avg, teams: sizes.length };
        if (cat === 'B') {
            // Beginner groups: EVERY member of every group gets the same MEDIUM trophy, whatever the place. The number is exact.
            // Plus the new beginners who are not registered yet (typed in the shopping list, 5 for now): they dance in a beginner group too.
            const all = sizes.reduce((p, q) => p + q, 0);
            const nb = compNewBeginners();
            tiers[1] += all + nb; sure.tiers[1] += all + nb; maxWinners += all;
            return;
        }
        // SURE part: whoever wins, a place always holds at least the smallest team of the category
        const minSize = sizes.length ? sizes[sizes.length - 1] : 0;
        for (let i = 0; i < 3; i++) sure.tiers[i] += (sizes.length > i ? minSize : 0);
        maxWinners += sizes.slice(0, 3).reduce((p, q) => p + q, 0);
        // MAX (no ties): any team can take any place, so each place needs the size of the biggest team of the category
        for (let i = 0; i < 3; i++) tiers[i] += (sizes.length > i ? (sizes[0] || 0) : 0);
    });
    // Participant trophies are for solo/group people only; everybody who did the extra activity has an extra trophy of their own.
    const compete = people.filter((x) => x.do_solo || x.do_group).length;
    const extraAll = people.filter((x) => x.do_activity).length;
    sure.participant = Math.max(0, compete - maxWinners);
    // GUESS for the participant trophies: everybody except the members of the podium teams (3 teams per category,
    // an average-sized team each). Never below the sure number, never above everybody.
    const teamWinners = Math.min(3, parts.A.teams) * parts.A.avg + (teamsInfo.B || []).reduce((p, q) => p + q, 0);   // A podium + every beginner group member
    // MAX participants = the podium A teams are the smallest ones (nobody ties)
    const aSizes = (teamsInfo.A || []).slice().sort((p, q) => p - q);
    const minWinTeams = aSizes.slice(0, Math.min(3, aSizes.length)).reduce((p, q) => p + q, 0) + (teamsInfo.B || []).reduce((p, q) => p + q, 0);
    const participantGuess = Math.min(compete, Math.max(sure.participant, compete - minWinTeams));
    const extraOnly = people.filter((x) => x.do_activity && !x.do_solo && !x.do_group).length;
    return { people: people.length, compete, extraAll, participantGuess, extraOnly, tiers, teamsInfo, parts, sure, maxBig: tiers.reduce((p, q) => p + q, 0) };
}

function renderCompetitionAdmin() {
    const box = document.getElementById('compAdmin');
    const ev = compEvent;
    const active = compActiveEntries();
    const solos = compSolos(), groupers = compGroupers(), acts = compActivities();
    const locked = ev.status !== 'registration';
    const countCat = (list, cat) => list.filter((x) => x.category === cat).length;
    const noCat = active.filter((x) => x.do_group && !x.category).length;   // only the groups need a category (A/B)
    const feeEntries = active.filter((x) => compNeedsFee(x, compStudent(x.student_id)));
    const charged = feeEntries.filter((x) => x.fee_tx_id).length;
    const tr = compTrophyEstimate();

    const teamOptions = (entry) => {
        const opts = compTeams.filter((tm) => tm.category === entry.category)
            .map((tm) => `<option value="${tm.id}" ${entry.team_id === tm.id ? 'selected' : ''}>${escapeHtml(tm.name)}</option>`).join('');
        return `<select onchange="compSetTeam(${entry.id}, this.value)" ${compBusy ? 'disabled' : ''} style="padding:4px 6px; font-size:0.85em;"><option value="">—</option>${opts}</select>`;
    };
    const tick = (entry, key) => `<input type="checkbox" ${entry[key] ? 'checked' : ''} ${compBusy || entry.withdrawn ? 'disabled' : ''} onchange="compSetFlag(${entry.id}, '${key}', this.checked)" style="width:16px; height:16px;">`;
    const row = (entry) => {
        const s = compStudent(entry.student_id) || { name: `#${entry.student_id}` };
        const needsCat = entry.do_group;   // only the groups have a category; solo is one competition for everybody
        const catSel = !needsCat ? '<span style="color:var(--ink-faint);">—</span>'
            : `<select onchange="compSetCategory(${entry.id}, this.value)" ${compBusy || entry.fee_tx_id ? 'disabled' : ''} style="padding:4px 6px; font-size:0.85em;">
                <option value="" ${!entry.category ? 'selected' : ''}>—</option>
                <option value="A" ${entry.category === 'A' ? 'selected' : ''}>A</option>
                <option value="B" ${entry.category === 'B' ? 'selected' : ''}>B</option></select>`;
        const age = Number(s.age);
        const feeTx = entry.fee_tx_id ? (typeof v2CreditTransactions !== 'undefined' ? v2CreditTransactions.find((t) => t.id === entry.fee_tx_id) : null) : null;
        const feeCell = entry.fee_tx_id && feeTx && feeTx.deleted_at ? `<span style="color:var(--ink-faint); font-weight:600;" title="The charge was deleted in the student's account: the money is back">fee deleted (refunded)</span>`
            : entry.fee_tx_id ? `<span style="color:var(--success); font-weight:600;">€${Number(ev.fee)} paid</span>`
            : (entry.do_activity || entry.do_volunteer) && !entry.do_solo && !entry.do_group
                ? '<span style="color:var(--ink-faint);">free (extra / volunteer)</span>'
                : (Number.isFinite(age) && age > 0 && age < 9 ? '<span style="color:var(--ink-faint);">free (under 9)</span>' : '');
        const q = [s.name, s.parentName || '', compLocationName(s.locationId), s.batch ? getBatchDisplayLabel(s.batch) : '', entry.category ? 'category ' + entry.category : '', (compTeams.find((tm) => tm.id === entry.team_id) || {}).name].join(' ').toLowerCase();
        return `<tr data-q="${escapeHtml(q)}" style="${entry.withdrawn ? 'opacity:0.45;' : ''}">
            <td style="padding:6px 8px; font-weight:600;">${studentLabelHtml(s)}${entry.withdrawn ? ' <span style="font-weight:400; color:var(--danger);">(cancelled)</span>' : ''}</td>
            <td style="padding:6px 8px; color:var(--ink-soft);">${s.age ?? '—'}</td>
            <td style="padding:6px 8px; color:var(--ink-soft);">${escapeHtml(compLocationName(s.locationId) || '—')}</td>
            <td style="padding:6px 8px; color:var(--ink-soft);">${escapeHtml(s.batch ? getBatchDisplayLabel(s.batch) : '—')}</td>
            <td style="padding:6px 4px; text-align:center;">${tick(entry, 'do_solo')}</td>
            <td style="padding:6px 4px; text-align:center;">${tick(entry, 'do_group')}</td>
            <td style="padding:6px 4px; text-align:center;">${tick(entry, 'do_activity')}</td>
            <td style="padding:6px 4px; text-align:center; white-space:nowrap;">${tick(entry, 'do_volunteer')}${entry.do_volunteer ? ` <span onclick="compEditRoles(${entry.id})" title="Change the jobs" style="cursor:pointer; font-size:0.78em; color:var(--accent); font-weight:700;">${escapeHtml(compRolesText(entry) || 'pick job')}</span>` : ''}</td>
            <td style="padding:6px 8px;">${catSel}</td>
            <td style="padding:6px 8px;">${entry.do_group && !entry.withdrawn ? teamOptions(entry) : ''}</td>
            <td style="padding:6px 8px; white-space:nowrap;">${feeCell}</td>
            <td style="padding:6px 8px; white-space:nowrap;">${entry.do_solo && !entry.withdrawn ? compSongCell('solo', entry.id, entry.solo_song_path, entry.solo_song_seconds) : ''}</td>
            <td style="padding:6px 8px; text-align:right;">${entry.withdrawn
                ? `<button class="btn btn-outline btn-sm" onclick="compRestore(${entry.id})">Restore</button>`
                : `<button class="btn btn-outline btn-sm" onclick="compWithdraw(${entry.id})">Remove</button>`}</td>
        </tr>`;
    };
    const teamsSummary = compTeams.map((tm) => {
        const members = groupers.filter((x) => x.team_id === tm.id).map((x) => (studentLabel(compStudent(x.student_id)) || '?') + ' (' + compDoes(x) + ')');
        return `<div style="border:1px solid var(--border-soft); border-radius:var(--radius-sm); padding:8px 10px; min-width:170px; flex:1;">
            <div style="font-weight:700;">${escapeHtml(tm.name)} <span style="color:var(--ink-faint); font-weight:500;">· ${tm.category} · ${members.length}</span></div>
            <div style="color:var(--ink-soft); font-size:0.82em; margin-top:4px;">${members.map(escapeHtml).join(', ') || '—'}</div>
            <div style="font-size:0.82em; margin-top:6px;">Group song: ${compSongCell('group', tm.id, tm.group_song_path, tm.group_song_seconds)}</div>
            <div style="margin-top:8px;"><button class="btn btn-outline btn-sm" onclick="compRemoveTeam(${tm.id})" ${compBusy ? 'disabled' : ''} title="Takes everybody out of the competition and deletes this team. Nobody is charged.">Remove team (everyone)</button></div></div>`;
    }).join('');
    const sorted = [...compEntries].sort((a, b) => (a.withdrawn - b.withdrawn)
        || String(a.category || 'Z').localeCompare(String(b.category || 'Z'))
        || String((compStudent(a.student_id) || {}).name || '').localeCompare(String((compStudent(b.student_id) || {}).name || '')));
    const stat = (label, val) => `<span>${label}: <b>${val}</b></span>`;

    box.innerHTML = `
    <div class="card" style="padding:18px 20px; margin-bottom:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
            <div>
                <h3 style="font-size:1.05em; margin:0;">${escapeHtml(ev.title)}</h3>
                <div style="color:var(--ink-soft); font-size:0.85em; margin-top:3px;">${compStatusLabel(ev.status)} · group registration closes ${compFmtDate(ev.reg_close)}${(ev.settings || {}).solo_close ? ` · solo and extra until ${compFmtDate(ev.settings.solo_close)}` : ''} · fee €${Number(ev.fee)} for solo + group together (extra activity and volunteering are free)</div>
            </div>
            <a class="btn btn-outline btn-sm" style="text-decoration:none;" href="comp/manifesto.pdf" target="_blank" rel="noopener">Rules PDF</a>
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:14px; margin:12px 0 6px; font-size:0.88em;">
            ${stat('Taking part', compParticipants().length)}${stat('Solo (one competition)', solos.length)}
            ${stat('Group', `${groupers.length} (A ${countCat(groupers, 'A')}, B ${countCat(groupers, 'B')})`)}${stat('Extra activity', acts.length)}${stat('Volunteers', compVolunteers().length)}
            ${noCat ? `<span style="color:var(--danger);">No category: <b>${noCat}</b></span>` : ''}
            ${locked ? `<span style="color:var(--success);">Fee charged: <b>${charged}/${feeEntries.length}</b></span>` : ''}
            ${stat('Solo songs', `${solos.filter((x) => x.solo_song_path).length}/${solos.length}`)}
            ${compTeams.length ? stat('Group songs', `${compTeams.filter((x) => x.group_song_path).length}/${compTeams.length}`) : ''}
        </div>
        <div style="font-size:0.85em; color:var(--ink-soft); margin-bottom:12px;">
            ${compTimeHtml()}
            🏆 Trophies: <b>${tr.people}</b> people take part, so at least ${tr.people} trophies. Sizes: <b>largest</b> for 1st place, <b>medium</b> for 2nd, <b>small</b> for 3rd (every member of a podium team gets his own). <b>Category B (beginners)</b>: every member of every group gets one <b>medium</b> trophy, whatever the place. And one <b>participant</b> trophy for every solo/group dancer who won nothing. <b>Extra activity</b>: everybody who does it has an extra trophy of their own, on top (also if they dance solo or group). Your teams (people per team): B <b>${tr.teamsInfo.B.join(', ') || '-'}</b> · A <b>${tr.teamsInfo.A.join(', ') || '-'}</b>; the trophy numbers are a guess from these. The exact numbers appear in the Control → Certificates tab after the results. 🎁 Volunteers (${compVolunteers().length} so far), judges and sponsors also get a thank-you gift.
        </div>
        ${compShoppingHtml(tr)}
        ${compBudgetHtml(tr)}
        ${compCouponsHtml()}
        ${compSongDetailsHtml()}
        <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:12px;">
            <input type="text" id="compAddSearch" placeholder="Add a student by name…" oninput="compRenderAddList()" style="padding:7px 9px; border-radius:var(--radius-sm); border:1px solid var(--border); font-size:0.88em; min-width:200px;">
            <select id="compAddSelect" style="padding:7px 9px; border-radius:var(--radius-sm); border:1px solid var(--border); font-size:0.88em; min-width:220px;"></select>
            <label style="font-size:0.85em;"><input type="checkbox" id="compAddSolo" checked> Solo</label>
            <label style="font-size:0.85em;"><input type="checkbox" id="compAddGroup" checked> Group</label>
            <label style="font-size:0.85em;"><input type="checkbox" id="compAddActivity"> Extra</label>
            <label style="font-size:0.85em;"><input type="checkbox" id="compAddVolunteer"> Volunteer</label>
            <button class="btn btn-outline btn-sm" onclick="compAddStudent()" ${compBusy ? 'disabled' : ''}>Add</button>
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:8px; margin-bottom:14px;">
            <button class="btn btn-outline btn-sm" onclick="compFillCategories()" ${compBusy || locked ? 'disabled' : ''}>Fill empty categories from batch</button>
            <button class="btn btn-outline btn-sm" onclick="compAddLocationTeams()" ${compBusy ? 'disabled' : ''} title="Adds every active student of Castelvetro and Mantova to Beginner (B), each location in its own team">Add Mantova + Castelvetro (B)</button>
            <button class="btn btn-outline btn-sm" onclick="compMakeAllTeams()" ${compBusy || locked ? 'disabled' : ''}>Make teams</button>
            <button class="btn btn-primary btn-sm" onclick="compLockTeams()" ${compBusy ? 'disabled' : ''}>${locked ? 'Charge fee to new people' : 'Lock teams + charge fee'}</button>
            ${(ev.status === 'locked' || ev.status === 'live') ? `<button class="btn btn-outline btn-sm" onclick="compReopen()" ${compBusy ? 'disabled' : ''}>Reopen registration</button>` : ''}
            <button class="btn btn-primary btn-sm" onclick="compOpenBoard()">Team builder (drag &amp; drop)</button>
            <button class="btn btn-outline btn-sm" onclick="compPrintTeams()" title="Colourful PDF: teams, solo performers and extra activities (names only)">Print teams (PDF)</button>
        </div>
        ${compTeams.length ? `<div style="display:flex; flex-wrap:wrap; gap:8px; margin-bottom:14px;">${teamsSummary}</div>` : ''}
        ${compDayHtml()}
        <div style="margin:8px 0;"><input type="search" id="compFilter" value="${escapeHtml(compFilterTerm)}" placeholder="Search by name, team, location, batch or category…" oninput="compApplyFilter(this.value)" style="width:100%; max-width:420px; padding:8px 10px; border-radius:var(--radius-sm); border:1px solid var(--border, #d7dbe6); font-size:0.92em;"> <span id="compFilterCount" style="color:var(--ink-faint); font-size:0.82em; margin-left:8px;"></span></div>
        <div style="overflow-x:auto;">
            <table style="width:100%; border-collapse:collapse; font-size:0.88em;">
                <thead><tr style="text-align:left; color:var(--ink-faint); font-size:0.85em;">
                    <th style="padding:6px 8px;">Name</th><th style="padding:6px 8px;">Age</th><th style="padding:6px 8px;">Location</th>
                    <th style="padding:6px 8px;">Batch</th><th style="padding:6px 4px;">Solo</th><th style="padding:6px 4px;">Group</th><th style="padding:6px 4px;">Extra</th><th style="padding:6px 4px;">Volunteer</th>
                    <th style="padding:6px 8px;">Category</th><th style="padding:6px 8px;">Team</th><th style="padding:6px 8px;">Fee</th><th style="padding:6px 8px;">Solo song</th><th></th></tr></thead>
                <tbody>${sorted.map(row).join('') || '<tr><td colspan="13" style="padding:10px; color:var(--ink-faint);">Nobody has registered yet.</td></tr>'}</tbody>
            </table>
        </div>
    </div>`;
    compApplyFilter(compFilterTerm);
    compRenderAddList();
    if (typeof compBoardRefresh === 'function') compBoardRefresh();
}

// Search box above the list: hides the rows that do not match (the page is not redrawn, so you keep typing)
let compFilterTerm = '';
function compApplyFilter(value) {
    compFilterTerm = String(value || '');
    const words = compFilterTerm.toLowerCase().split(/\s+/).filter(Boolean);
    if (typeof document.querySelectorAll !== 'function') return;
    const rows = [...document.querySelectorAll('#compAdmin tr[data-q]')];
    let shown = 0;
    rows.forEach((tr) => { const ok = words.every((w) => tr.dataset.q.includes(w)); tr.style.display = ok ? '' : 'none'; if (ok) shown++; });
    const c = document.getElementById('compFilterCount');
    if (c) c.textContent = words.length ? shown + ' of ' + rows.length : '';
}

function compRenderAddList() {
    const sel = document.getElementById('compAddSelect');
    if (!sel) return;
    const term = (document.getElementById('compAddSearch').value || '').toLowerCase();
    const taken = new Set(compEntries.filter((e) => !e.withdrawn).map((e) => e.student_id));
    const list = students.filter((s) => !taken.has(s.id) && (term ? (s.name + ' ' + (s.parentName || '')).toLowerCase().includes(term) : isStudentActive(s)))
        .sort((a, b) => a.name.localeCompare(b.name));
    sel.innerHTML = list.map((s) => `<option value="${s.id}">${escapeHtml(studentLabel(s))}</option>`).join('') || '<option value="">No students</option>';
}

async function compRun(fn) {
    if (compBusy) return;
    compBusy = true; renderCompetitionAdmin();
    try { await fn(); } catch (err) { console.error(err); alert('Something went wrong: ' + (err.message || err)); }
    finally { compBusy = false; await loadCompetitionAdmin(); }
}
function compCheck({ error }) { if (error) throw error; }

function compAddStudent() {
    const id = Number(document.getElementById('compAddSelect').value);
    const solo = document.getElementById('compAddSolo').checked, group = document.getElementById('compAddGroup').checked, activity = document.getElementById('compAddActivity').checked, volunteer = document.getElementById('compAddVolunteer').checked;
    if (!id) return;
    if (!(solo || group || activity || volunteer)) { alert('Tick at least one: Solo, Group, Extra or Volunteer.'); return; }
    const s = compStudent(id);
    return compRun(async () => {
        const existing = compEntries.find((e) => e.student_id === id);
        const category = solo || group ? compDefaultCategory(s && s.batch) : null;
        const flags = { do_solo: solo, do_group: group, do_activity: activity, do_volunteer: volunteer, kind: compKindFor(solo, group) };
        if (volunteer && !(existing && (existing.volunteer_roles || []).length)) flags.volunteer_roles = ['backstage'];   // change it with a click on the job
        if (existing) compCheck(await supabaseClient.from('comp_entries').update({ withdrawn: false, ...flags, category: existing.category || category }).eq('id', existing.id));
        else compCheck(await supabaseClient.from('comp_entries').insert({ event_id: compEvent.id, student_id: id, ...flags, category }));
    });
}
// Changing a tick: group off → no team; solo and group both off → the old "kind" follows.
function compSetFlag(entryId, key, value) {
    const e = compEntries.find((x) => x.id === entryId);
    const next = { do_solo: e.do_solo, do_group: e.do_group, do_activity: e.do_activity, do_volunteer: e.do_volunteer, [key]: value };
    if (!(next.do_solo || next.do_group || next.do_activity || next.do_volunteer)) { alert('Tick at least one, or press Remove.'); renderCompetitionAdmin(); return; }
    const patch = { [key]: value, kind: compKindFor(next.do_solo, next.do_group) };
    if (!next.do_group) patch.team_id = null;
    if (key === 'do_volunteer') patch.volunteer_roles = value ? ((e.volunteer_roles || []).length ? e.volunteer_roles : ['backstage']) : [];
    if ((next.do_solo || next.do_group) && !e.category) patch.category = compDefaultCategory((compStudent(e.student_id) || {}).batch);
    return compRun(async () => { compCheck(await supabaseClient.from('comp_entries').update(patch).eq('id', entryId)); });
}
// Click the job text to change it: one job per person.
function compEditRoles(entryId) {
    const e = compEntries.find((x) => x.id === entryId);
    const keys = Object.keys(COMP_VOL_ROLES);
    const typed = (prompt('Job (one of: ' + keys.join(', ') + ')', (e.volunteer_roles || [])[0] || '') || '').trim().toLowerCase();
    if (!typed) return;
    if (!keys.includes(typed)) { alert('Use one of: ' + keys.join(', ')); return; }
    return compRun(async () => { compCheck(await supabaseClient.from('comp_entries').update({ volunteer_roles: [typed] }).eq('id', entryId)); });
}
function compSetActivityPaid(entryId, v) {
    return compRun(async () => { compCheck(await supabaseClient.from('comp_entries').update({ activity_paid: v || null }).eq('id', entryId)); });
}
function compSetCategory(entryId, cat) {
    return compRun(async () => {
        compCheck(await supabaseClient.from('comp_entries').update({ category: cat || null, team_id: null }).eq('id', entryId));
    });
}
function compSetTeam(entryId, teamId) {
    return compRun(async () => {
        compCheck(await supabaseClient.from('comp_entries').update({ team_id: teamId ? Number(teamId) : null }).eq('id', entryId));
    });
}
function compFillCategories() {
    return compRun(async () => {
        for (const e of compActiveEntries().filter((x) => (x.do_solo || x.do_group) && !x.category)) {
            compCheck(await supabaseClient.from('comp_entries').update({ category: compDefaultCategory((compStudent(e.student_id) || {}).batch) }).eq('id', e.id));
        }
    });
}

// Fixed location teams (every non-Cremona location, category B) keep their
// students; everyone else in each category is split into balanced teams.
// Re-running wipes and rebuilds the non-fixed teams.
function compMakeAllTeams() {
    const compete = compGroupers();
    if (compete.some((x) => !x.category)) { alert('Some dancers have no category yet. Set it (or press "Fill empty categories") first.'); return; }
    if (compTeams.length && !confirm('Make the teams again? The current teams (and any moves you made by hand) are replaced.')) return;
    return compRun(async () => {
        const fixedByLocation = {};
        const pools = { A: [], B: [] };
        compete.forEach((e) => {
            const s = compStudent(e.student_id) || {};
            const d = { ...s, entryId: e.id };
            if (e.category === 'B' && !compIsCremona(s.locationId)) (fixedByLocation[s.locationId] = fixedByLocation[s.locationId] || []).push(d);
            else pools[e.category].push(d);
        });
        compCheck(await supabaseClient.from('comp_entries').update({ team_id: null }).eq('event_id', compEvent.id));
        compCheck(await supabaseClient.from('comp_teams').delete().eq('event_id', compEvent.id));
        let order = 0;
        const createTeam = async (category, name, fixed, locationId) => {
            const { data, error } = await supabaseClient.from('comp_teams')
                .insert({ event_id: compEvent.id, category, name, fixed, location_id: locationId || null, sort_order: order++ }).select().single();
            if (error) throw error;
            return data;
        };
        const assign = async (team, members) => {
            const ids = members.map((m) => m.entryId);
            if (ids.length) compCheck(await supabaseClient.from('comp_entries').update({ team_id: team.id }).in('id', ids));
        };
        for (const cat of ['A', 'B']) {
            if (!pools[cat].length) continue;
            const split = compMakeTeams(pools[cat]);
            for (let i = 0; i < split.length; i++) await assign(await createTeam(cat, `${cat}${i + 1}`, false, null), split[i]);
        }
        for (const [locId, members] of Object.entries(fixedByLocation)) {
            await assign(await createTeam('B', `Team ${compLocationName(Number(locId))}`, true, Number(locId)), members);
        }
    });
}

// Charges the fee once per person (fee_tx_id remembers it, so pressing again
// only charges people added after the lock).
function compLockTeams() {
    const noCategory = compActiveEntries().filter((x) => x.do_group && !x.category);   // solo has no category any more
    if (noCategory.length) { alert('These people have no category yet (A or B), needed for the groups: ' + noCategory.map((x) => studentLabel(compStudent(x.student_id))).join(', ')); return; }
    const missingTeam = compGroupers().filter((x) => !x.team_id);
    if (missingTeam.length) {
        alert('These dancers have no team yet: ' + missingTeam.map((x) => studentLabel(compStudent(x.student_id))).join(', '));
        return;
    }
    // one fee per person, whatever they ticked; under 9 and extra-activity-only are not charged
    const toCharge = compActiveEntries().filter((x) => compNeedsFee(x, compStudent(x.student_id)) && !x.fee_tx_id);
    const fee = Number(compEvent.fee);
    const first = compEvent.status === 'registration';
    if (!toCharge.length && !first) { alert('Everyone has already been charged.'); return; }
    if (!confirm(`${first ? 'Lock the teams (registration closes) and charge' : 'Charge'} €${fee} to ${toCharge.length} ${toCharge.length === 1 ? 'person' : 'people'}?\n(One fee for solo + group together. Free: under 9, extra activity and volunteering.)\n\nIt shows in each student's account as "${compEvent.title}".`)) return;
    return compRun(async () => {
        const failed = [];
        for (const e of toCharge) {
            const { data: tx, error } = await supabaseClient.from('v2_credit_transactions')
                .insert({ student_id: e.student_id, type: 'extra_charge', amount: -fee, note: compEvent.title })
                .select().single();
            if (error) { console.error('fee charge failed', e, error); failed.push(e); continue; }
            v2CreditTransactions.push(tx);
            await recomputeV2Balance(e.student_id);
            const { error: linkErr } = await supabaseClient.from('comp_entries').update({ fee_tx_id: tx.id }).eq('id', e.id);
            if (linkErr) {
                // charged but not remembered: take that charge back, otherwise the next press would charge this person again
                console.error('could not link fee row', e, linkErr);
                await supabaseClient.from('v2_credit_transactions').update({ deleted_at: new Date().toISOString() }).eq('id', tx.id);
                tx.deleted_at = new Date().toISOString();
                await recomputeV2Balance(e.student_id);
                failed.push(e);
            }
        }
        if (first) compCheck(await supabaseClient.from('comp_events').update({ status: 'locked' }).eq('id', compEvent.id));
        if (typeof renderStudentsList === 'function') renderStudentsList();
        if (typeof renderPaymentsList === 'function') renderPaymentsList();
        if (failed.length) alert('Could NOT charge: ' + failed.map((x) => studentLabel(compStudent(x.student_id))).join(', ') + '. Press the button again for them.');
    });
}
function compReopen() {
    if (!confirm('Reopen registration? Fees already charged stay charged.')) return;
    return compRun(async () => { compCheck(await supabaseClient.from('comp_events').update({ status: 'registration' }).eq('id', compEvent.id)); });
}
// Removing a dancer who was already charged offers to give the fee back
// (soft-deletes the charge row, same as the ledger's trash button).
// Removing somebody after the lock does NOT give the fee back by itself (coach, 2026-11-17): if you want to
// refund, delete the charge in the student's account (the trash button in the ledger). The charge stays linked
// to the entry, so a restored person is not charged twice.
function compWithdraw(entryId) {
    const e = compEntries.find((x) => x.id === entryId);
    const name = studentLabel(compStudent(e.student_id));
    const paid = !!e.fee_tx_id;
    const note = paid ? `\nThe €${Number(compEvent.fee)} fee stays charged. To give it back, delete the charge in ${name}'s account.` : '';
    if (!confirm(`Remove ${name} from the competition?` + note)) return;
    return compRun(async () => {
        compCheck(await supabaseClient.from('comp_entries').update({ withdrawn: true, team_id: null }).eq('id', entryId));
    });
}
// Takes a whole team out of the competition: every member is cancelled (like Remove, one by one) and the team is deleted.
// No fee is charged or given back here. Anybody you add again later is charged by "Charge fee to new people" / "Lock teams + charge fee".
// What a person takes part in, for example "Solo + Group" or "Group + Extra"
function compDoes(x) {
    const parts = [x.do_solo && 'Solo', x.do_group && 'Group', x.do_activity && 'Extra', x.do_volunteer && 'Volunteer'].filter(Boolean);
    return parts.join(' + ') || '—';
}
function compRemoveTeam(teamId) {
    const tm = compTeams.find((x) => x.id === teamId);
    if (!tm) return;
    const members = compEntries.filter((x) => x.team_id === teamId && !x.withdrawn);
    const paid = members.filter((x) => x.fee_tx_id);
    const NL = String.fromCharCode(10);
    const names = members.map((x) => (studentLabel(compStudent(x.student_id)) || '?') + ' (' + compDoes(x) + ')').join(', ') || 'nobody';
    const note = paid.length ? paid.length + ' of them were already charged: that fee stays charged. To give it back, delete the charge in the student account.' : 'Nobody in this team has been charged.';
    if (!confirm('Remove ' + tm.name + ' and take these ' + members.length + ' out of the competition?' + NL + NL + names + NL + NL + note + NL + NL + 'You can add them again one by one (Add a student, or Restore).')) return;
    return compRun(async () => {
        if (members.length) compCheck(await supabaseClient.from('comp_entries').update({ withdrawn: true, team_id: null }).in('id', members.map((x) => x.id)));
        compCheck(await supabaseClient.from('comp_entries').update({ team_id: null }).eq('team_id', teamId));
        compCheck(await supabaseClient.from('comp_teams').delete().eq('id', teamId));
    });
}
function compRestore(entryId) {
    return compRun(async () => { compCheck(await supabaseClient.from('comp_entries').update({ withdrawn: false }).eq('id', entryId)); });
}

// Same colourful PDF as the Team builder (teams, solo performers, extra activities; names only).
// The plain print page below is only a fallback if comp-teams.js did not load.
function compPrintTeams() {
    if (typeof compBoardExportPdf === 'function') return compBoardExportPdf();
    return compPrintTeamsPlain();
}
function compPrintTeamsPlain() {
    const compete = compGroupers();
    const kids = compActivities();
    const block = (title, names) => `<h3>${escapeHtml(title)} (${names.length})</h3><ol>${names.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ol>`;
    const nameOf = (x) => (compStudent(x.student_id) || {}).name || '?';
    const html = compTeams.map((tm) => block(`${tm.name} · Category ${tm.category}`, compete.filter((x) => x.team_id === tm.id).map(nameOf).sort()))
        .join('') + (kids.length ? block('Extra activity', kids.map(nameOf).sort()) : '');
    const w = window.open('', '_blank');
    if (!w) { alert('Allow pop-ups to print.'); return; }
    w.document.write(`<!doctype html><meta charset="utf-8"><title>${escapeHtml(compEvent.title)} · Teams</title>
        <style>body{font-family:Arial,sans-serif;padding:24px;columns:2;} h1{column-span:all;} h3{margin:14px 0 4px;break-after:avoid;} ol{margin:0 0 8px;break-inside:avoid;}</style>
        <h1>${escapeHtml(compEvent.title)} · Teams</h1>${html}<script>window.print()<\/script>`);
    w.document.close();
}

// ---------- songs (admin side) ----------
function compSecs(x) { const n = Math.round(Number(x) || 0); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`; }
function compSongCell(kind, id, path, secs) {
    const has = !!path;
    const play = has
        ? `<a href="${supabaseClient.storage.from('comp-songs').getPublicUrl(path).data.publicUrl}" target="_blank" rel="noopener" style="font-weight:600; color:var(--success);">${secs ? compSecs(secs) : 'play'}</a>`
        : '<span style="color:var(--danger); font-weight:600;">missing</span>';
    return `${play} <label style="cursor:pointer; color:var(--accent); font-weight:600; margin-left:6px;">${has ? 'change' : 'upload'}<input type="file" accept="audio/*" style="display:none;" onchange="compAdminUploadSong('${kind}', ${id}, this)"></label>`;
}
// Same rule as the member upload (and _comp_song_range in competition_rules2.sql),
// the same for every category: solo 3:00 to 4:00, group 4:00 to 5:00, with a 15 second buffer at the start and the end of
// each range (coach, 2026-12-02): solo 2:45 to 4:15, group 3:45 to 5:15.
function compSongRange(category, kind) {
    return kind === 'solo' ? [165, 255] : [225, 315];
}
function compAudioSecondsAdmin(file) {
    return new Promise((resolve) => {
        const url = URL.createObjectURL(file);
        const a = new Audio();
        const done = (v) => { URL.revokeObjectURL(url); resolve(v); };
        a.preload = 'metadata';
        a.onloadedmetadata = () => done(Number.isFinite(a.duration) ? a.duration : null);
        a.onerror = () => done(null);
        setTimeout(() => done(null), 15000);
        a.src = url;
    });
}
async function compAdminUploadSong(kind, id, input) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    const row = kind === 'solo' ? compEntries.find((e) => e.id === id) : compTeams.find((t) => t.id === id);
    const secs = await compAudioSecondsAdmin(file);
    if (!secs) { alert('This file cannot be played. Use an MP3 or M4A.'); return; }
    const [min, max] = compSongRange(row.category, kind);
    if ((secs < min || secs > max) && !confirm(`This song is ${compSecs(secs)}; the rule is ${compSecs(min)} to ${compSecs(max)}. Upload it anyway?`)) return;
    return compRun(async () => {
        const ext = (file.name.match(/\.([a-z0-9]{2,4})$/i) || [, 'mp3'])[1].toLowerCase();
        const path = `songs/${compEvent.id}/${crypto.randomUUID()}.${ext}`;
        const up = await supabaseClient.storage.from('comp-songs').upload(path, file, { contentType: file.type || 'audio/mpeg' });
        if (up.error) throw up.error;
        const name = file.name.replace(/\.[^.]+$/, '').slice(0, 120);
        const secs1 = secs ? Math.round(secs * 10) / 10 : null;
        if (kind === 'solo') compCheck(await supabaseClient.from('comp_entries').update({ solo_song_path: path, solo_song_seconds: secs1, solo_song_name: name }).eq('id', id));
        else compCheck(await supabaseClient.from('comp_teams').update({ group_song_path: path, group_song_seconds: secs1, group_song_name: name, group_song_by: null }).eq('id', id));
    });
}

// ---------- competition day: PINs + screens ----------
const COMP_ROLES = [['judge1', 'Judge 1'], ['judge2', 'Judge 2'], ['judge3', 'Judge 3'], ['staff', 'Staff (sound, anchor, projector, door)']];
function compDayHtml() {
    if (compPins === null) return `<div style="background:var(--bg); border-radius:var(--radius-sm); padding:10px 12px; margin-bottom:14px; font-size:0.85em; color:var(--ink-soft);">Songs and competition day: run <b>competition_live.sql</b> in Supabase.</div>`;
    const pin = (r) => (compPins.find((p) => p.role === r) || {});
    const link = (role, label) => `<a class="btn btn-outline btn-sm" style="text-decoration:none;" href="comp.html?role=${role}" target="_blank" rel="noopener">${label}</a>`;
    return `<details style="border:1px solid var(--border-soft); border-radius:var(--radius-sm); padding:10px 12px; margin-bottom:14px;">
        <summary style="font-weight:700; cursor:pointer;">Competition day: PINs and screens</summary>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(210px, 1fr)); gap:10px; margin:12px 0;">
            ${COMP_ROLES.map(([r, label]) => `<div class="field" style="margin:0;"><label>${label} PIN</label>
                <input id="compPin_${r}" inputmode="numeric" maxlength="8" placeholder="6 to 8 digits" value="${escapeHtml(pin(r).pin || '')}" style="width:100%;">
                ${r.startsWith('judge') ? `<input id="compJudgeName_${r}" placeholder="Judge name (optional)" value="${escapeHtml(pin(r).judge_name || '')}" style="width:100%; margin-top:6px;">` : ''}</div>`).join('')}
        </div>
        <button class="btn btn-outline btn-sm" onclick="compRandomPins()">Random PINs</button>
        <button class="btn btn-outline btn-sm" onclick="compSavePins()" ${compBusy ? 'disabled' : ''}>Save PINs</button>
        <span style="color:var(--ink-faint); font-size:0.82em; margin-left:6px;">8 wrong PINs from one device block it for 15 minutes.</span>
        ${compSecretLinksHtml()}
        <div style="display:flex; flex-wrap:wrap; gap:8px; margin-top:12px;">
            ${link('control', 'Control (you)')}${link('judge1', 'Judge 1')}${link('judge2', 'Judge 2')}${link('judge3', 'Judge 3')}
            ${link('sound', 'Sound')}${link('anchor', 'Anchor')}${link('projector', 'Projector')}${link('door', 'Door')}
            <a class="btn btn-outline btn-sm" style="text-decoration:none;" href="comp.html?role=control&demo=1" target="_blank" rel="noopener">Practice run (fake data)</a>
        </div>
    </details>`;
}
function compSavePins() {
    const rows = COMP_ROLES.map(([r]) => ({
        event_id: compEvent.id, role: r,
        pin: (document.getElementById('compPin_' + r).value || '').trim(),
        judge_name: r.startsWith('judge') ? (document.getElementById('compJudgeName_' + r).value || '').trim() || null : null
    }));
    if (rows.some((x) => x.pin && !/^\d{6,8}$/.test(x.pin))) { alert('PINs must be 6 to 8 digits.'); return; }
    const pins = rows.filter((x) => x.pin).map((x) => x.pin);
    if (new Set(pins).size !== pins.length) { alert('Every role needs a different PIN.'); return; }
    return compRun(async () => {
        compCheck(await supabaseClient.from('comp_pins').delete().eq('event_id', compEvent.id));
        const keep = rows.filter((x) => x.pin);
        if (keep.length) compCheck(await supabaseClient.from('comp_pins').insert(keep));
    });
}

// Fills every PIN box with a different random 8-digit PIN (press Save after).
function compRandomPins() {
    const used = new Set();
    COMP_ROLES.forEach(([r]) => {
        let p;
        do { const a = new Uint32Array(1); crypto.getRandomValues(a); p = String(10000000 + (a[0] % 90000000)); } while (used.has(p));
        used.add(p);
        document.getElementById('compPin_' + r).value = p;
    });
}

// ---------- secret links: role + PIN hidden in the link ----------
// Must match decodeSecret() in comp-live.js.
const COMP_SECRET_CODES = { judge1: 'j1', judge2: 'j2', judge3: 'j3', sound: 's', anchor: 'a', projector: 'p', door: 'd' };
function compSecretLink(role, pin) {
    const key = 'bhangra-sway';
    const txt = `${COMP_SECRET_CODES[role]}:${pin}`;
    const raw = Array.from(txt, (ch, i) => String.fromCharCode(ch.charCodeAt(0) ^ key.charCodeAt(i % key.length))).join('');
    const code = btoa(raw).replace(/[+]/g, '-').replace(/[/]/g, '_').replace(/=+$/, '');
    return `${location.origin}${location.pathname.replace(/[^/]*$/, '')}comp.html#${code}`;
}
function compSecretLinksHtml() {
    const pinOf = (r) => ((compPins || []).find((p) => p.role === r) || {}).pin;
    const labels = { judge1: 'Judge 1', judge2: 'Judge 2', judge3: 'Judge 3', sound: 'Sound', anchor: 'Anchor', projector: 'Projector', door: 'Door' };
    const rows = Object.keys(labels).map((r) => {
        const pin = pinOf(r.startsWith('judge') ? r : 'staff');
        return pin
            ? `<button class="btn btn-outline btn-sm" onclick="compCopySecret('${r}')">Copy ${labels[r]} link</button>`
            : `<span class="btn btn-outline btn-sm" style="opacity:.5; cursor:default;">${labels[r]}: save a PIN first</span>`;
    }).join('');
    return `<div style="margin-top:12px;"><div style="font-weight:700; font-size:0.88em;">Secret links (no PIN to type; a new PIN makes old links stop working)</div>
        <div style="display:flex; flex-wrap:wrap; gap:8px; margin-top:8px;">${rows}</div></div>`;
}
async function compCopySecret(role) {
    const pin = ((compPins || []).find((p) => p.role === (role.startsWith('judge') ? role : 'staff')) || {}).pin;
    if (!pin) return;
    const url = compSecretLink(role, pin);
    try { await navigator.clipboard.writeText(url); alert('Link copied. Paste it in WhatsApp to the person:\n' + url); }
    catch (e) { prompt('Copy this link:', url); }
}

// ---------- shopping list: trophies and thank-you gifts ----------
// "Needed" is what to buy (the maximum for trophies, no ties),
// "Bought" is typed by the coach, "Still to buy" is the difference.
// Saved in comp_events.settings.shopping so every device sees the same.
// the four name lists the coach types in Control → Certificates (comp_events.settings.lists)
function compListCount(key) { return (((compEvent.settings || {}).lists || {})[key] || '').split('\n').map((x) => x.trim()).filter(Boolean).length; }
function compShopping() { return ((compEvent && compEvent.settings) || {}).shopping || {}; }
function compShoppingHtml(tr) {
    const sh = compShopping();
    const num = (k, d) => (Number.isFinite(Number(sh[k])) && sh[k] !== undefined && sh[k] !== null && sh[k] !== '' ? Number(sh[k]) : d);
    const rows = [
        { key: 'tier1', label: 'Largest trophies (1st place)', need: tr.tiers[0], sure: tr.sure.tiers[0], fixed: true, hint: 'max: 1 solo winner + the biggest A team' },
        { key: 'tier2', label: 'Medium trophies (2nd place + every beginner)', need: tr.tiers[1], sure: tr.sure.tiers[1], fixed: true, hint: `every beginner-group member: ${(tr.teamsInfo.B || []).reduce((p, q) => p + q, 0)} registered + ${compNewBeginners()} new, plus 1 solo winner and the biggest A team` },
        { key: 'tier3', label: 'Small trophies (3rd place)', need: tr.tiers[2], sure: tr.sure.tiers[2], fixed: true, hint: 'max: 1 solo winner + the biggest A team' },
        { key: 'wood', label: 'Wooden shields (participants + extra activity + volunteers)', need: (tr.participantGuess ?? tr.compete) + tr.extraOnly + compHelpersOnly().length, sure: tr.sure.participant + tr.extraOnly + compHelpersOnly().length, fixed: true, hint: `participants max ${tr.participantGuess ?? tr.compete} + only-extra-activity ${tr.extraOnly} + volunteers who do nothing else ${compHelpersOnly().length}: whoever dances solo/group gets no extra shield for the extra activity or volunteering` },
        { key: 'judges', label: 'Judge gifts', need: num('judges_need', compListCount('judges') || 3), fixed: false },
        { key: 'sponsors', label: 'Sponsor gifts', need: num('sponsors_need', compListCount('sponsors')), fixed: false },
        { key: 'guests', label: 'Guest performer gifts', need: num('guests_need', compListCount('guests')), fixed: false }
    ];
    const cell = 'padding:5px 8px; border-top:1px solid var(--border-soft, #eceef4);';
    const input = (key, val, w) => `<input type="number" min="0" value="${val}" onchange="compShopSet('${key}', this.value)" ${compBusy ? 'disabled' : ''} style="width:${w || 64}px; padding:4px 6px; border-radius:6px; border:1px solid var(--border, #d7dbe6); font-size:0.95em;">`;
    const body = rows.map((r) => {
        const bought = num(r.key + '_bought', 0);
        const left = Math.max(0, r.need - bought);
        return `<tr>
            <td style="${cell} font-weight:600;">${r.label}${r.hint ? ` <span style="color:var(--ink-faint); font-weight:400; font-size:0.8em;">(${r.hint})</span>` : ''}</td>
            <td style="${cell} text-align:center;">${r.fixed ? `<b>${r.need}</b>` : input(r.key + '_need', r.need)}</td>
            <td style="${cell} text-align:center; color:var(--success, #16a34a); font-weight:700;">${r.sure !== undefined ? r.sure : ''}</td>
            <td style="${cell} text-align:center;">${input(r.key + '_bought', bought)}</td>
            <td style="${cell} text-align:center; font-weight:800; color:${left === 0 ? 'var(--success, #16a34a)' : 'var(--danger, #dc2626)'};">${left === 0 ? (bought > r.need ? `✓ ${bought - r.need} spare` : '✓ done') : left}</td></tr>`;
    }).join('');
    const totalLeft = rows.reduce((t, r) => t + Math.max(0, r.need - num(r.key + '_bought', 0)), 0);
    return `<details style="border:1px solid var(--border-soft, #eceef4); border-radius:var(--radius-sm); padding:8px 12px; margin-bottom:12px;">
        <summary style="cursor:pointer; font-weight:700; font-size:0.9em;">🛒 Shopping list: trophies and gifts <span style="font-weight:600; color:${totalLeft ? 'var(--danger, #dc2626)' : 'var(--success, #16a34a)'};">${totalLeft ? totalLeft + ' still to buy' : 'everything bought ✓'}</span></summary>
        <div style="font-size:0.88em; margin-top:8px;">New beginners not registered yet: <input type="number" min="0" value="${compNewBeginners()}" onchange="compShopSet('new_beginners', this.value)" ${compBusy ? 'disabled' : ''} style="width:64px; padding:4px 6px; border-radius:6px; border:1px solid var(--border, #d7dbe6);"> <span style="color:var(--ink-faint); font-size:0.85em;">(each one gets a medium trophy, so they are added to the medium count below)</span></div>
        <table style="width:100%; border-collapse:collapse; font-size:0.88em; margin-top:8px;">
            <thead><tr style="text-align:left; color:var(--ink-faint); font-size:0.82em;"><th style="padding:4px 8px;">What</th><th style="padding:4px 8px; text-align:center;">Needed (max)</th><th style="padding:4px 8px; text-align:center;" title="The least you will need, whoever wins">Sure (buy now)</th><th style="padding:4px 8px; text-align:center;">Bought</th><th style="padding:4px 8px; text-align:center;">Still to buy</th></tr></thead>
            <tbody>${body}</tbody></table>
        <div style="color:var(--ink-faint); font-size:0.78em; margin-top:6px;">Type how many you have bought. Judge and sponsor numbers you set yourself. Trophies: "Needed (max)" is the most you can ever need, with no ties: every place can go to your biggest team, so buy this much and nothing will be short. "Sure" is the least you will need whoever wins.</div>
    </details>`;
}
async function compShopSet(key, value) {
    const n = Math.max(0, Math.floor(Number(value) || 0));
    const shopping = { ...compShopping(), [key]: n };
    const settings = { ...(compEvent.settings || {}), shopping };
    const { error } = await supabaseClient.from('comp_events').update({ settings }).eq('id', compEvent.id);
    if (error) { alert('Not saved: ' + error.message); return; }
    compEvent.settings = settings;
    renderCompetitionAdmin();
    const d = document.querySelector('#compAdmin details'); if (d) d.open = true;
}

// ---------- free invitation coupons (competition_coupons.sql) ----------
function compCouponsHtml() {
    if (compCoupons === null) return '';
    const used = compCoupons.filter((c) => c.used_at).length;
    const byStudent = {};
    compCoupons.forEach((c) => { (byStudent[c.student_id] = byStudent[c.student_id] || []).push(c); });
    const rows = Object.entries(byStudent).map(([sid, list]) => {
        const name = studentLabel(compStudent(Number(sid))) || '#' + sid;
        return `<tr><td style="padding:5px 8px; font-weight:600; vertical-align:top;">${escapeHtml(name)} <span style="color:var(--ink-faint); font-weight:400;">(${list.length})</span></td>
            <td style="padding:5px 8px;">${list.map((c) => `<span style="display:inline-flex; align-items:center; gap:4px; margin:2px 6px 2px 0; padding:2px 8px; border-radius:999px; background:${c.used_at ? '#eef7ee' : '#eef0f6'}; ${compLooksMulti(c) ? 'border:2px solid #e8912d;' : ''} font-size:0.85em;">${escapeHtml((c.guest_name + ' ' + (c.guest_surname || '')).trim())}${c.guest_phone ? ' · ' + escapeHtml(c.guest_phone) : ''}${compSeatOfCoupon(c.id) ? ' <span title="Seat">🪑 ' + escapeHtml(compSeatOfCoupon(c.id).seat) + '</span>' : (c.used_at || compSeats === null ? '' : ' <span style="color:var(--danger); font-size:0.9em;" title="This guest has no seat yet: the student chooses it in the app, or you give one in the Seat map">no seat</span>')} <b style="letter-spacing:1px;">${escapeHtml(c.code)}</b>${c.used_at ? ' ✓' : ` <span style="cursor:pointer;" title="Split into one ticket per person" onclick="compSplitCoupon(${c.id})">✂</span> <span style="cursor:pointer; color:var(--danger);" title="Delete this coupon" onclick="compDeleteCoupon(${c.id})">×</span>`}</span>`).join('')}</td></tr>`;
    }).join('');
    return `<details data-guests style="border:1px solid var(--border-soft, #eceef4); border-radius:var(--radius-sm); padding:8px 12px; margin-bottom:12px;">
        <summary style="cursor:pointer; font-weight:700; font-size:0.9em;">🎟 Guests (entry is free for everyone): <b>${compCoupons.length}</b> invited, <b>${used}</b> came in, <b>${compCoupons.length - used}</b> still to come</summary>
        <div style="color:var(--ink-faint); font-size:0.8em; margin:6px 0;">Every student who takes part gets ONE QR code for the whole family and adds the guests (name and surname) in the app. The student sends the QR to the relatives. At the door the staff scans it, sees all the guests and ticks each one when they arrive; the others can be ticked later with the same QR. Nobody pays.</div>
        <div style="font-size:0.88em; margin:6px 0;">🪑 Guest seats: <b>${compHallPeople()}</b> of <label style="display:inline;"><input type="number" min="1" value="${compCapacity()}" onchange="compSetCapacity(this.value)" style="width:70px; padding:3px 6px;"></label> invited. Dancers and helpers need no seat. No more invitations when it is full.<br><span class="faint">Theatre: 278 seats. The first 3 Platea rows A, B, C (46 seats, closest to the stage) are kept for judges and special guests, you decide who sits there. Platea rows K, L (left) and V, Z (right) are kept for our students. The other 218 seats are free seating for guests.</span></div>
        <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:6px;">
            <button class="btn btn-outline btn-sm" onclick="compGuestsPrintPdf()" ${compCoupons.length ? '' : 'disabled'}>🖨 Print the guest list (PDF)</button>
            <button class="btn btn-outline btn-sm" onclick="compSeatMapOpen()">🪑 Seat map${compSeats ? ' (' + compSeats.length + ' seats given' + (compCoupons.length - compSeats.filter((x) => x.coupon_id).length > 0 ? ', ' + (compCoupons.length - compSeats.filter((x) => x.coupon_id).length) + ' guests without a seat' : '') + ')' : ''}</button>
            <button class="btn btn-outline btn-sm" onclick="compGuestsCsv()" ${compCoupons.length || compWalkins.length ? '' : 'disabled'}>Download CSV</button></div>
        ${compWalkins.length ? `<div style="font-size:0.85em; margin:6px 0;">🚪 <b>${compWalkins.length}</b> unknown guests written at the door: ${compWalkins.map((w) => escapeHtml(w.name + ' ' + w.surname) + ' (for ' + escapeHtml(w.for_name || '') + ')').join(', ')}</div>` : ''}
        <table style="width:100%; border-collapse:collapse; font-size:0.88em;">${rows || '<tr><td style="padding:6px 8px; color:var(--ink-faint);">No coupons yet.</td></tr>'}</table>
    </details>`;
}
// One ticket = ONE person. Entries that look like several people (commas, &, "e", 3+ words in the name) get an orange outline and a scissors button.
const COMP_MULTI_SEP = /\s*(?:,|;|&|\+|\/|\s+e\s+|\s+ed\s+|\s+and\s+)\s*/i;
function compLooksMulti(c) {
    const n = String(c.guest_name || '').trim(), s = String(c.guest_surname || '').trim();
    return COMP_MULTI_SEP.test(n) || COMP_MULTI_SEP.test(s) || n.split(/\s+/).length >= 3 || (n + ' ' + s).trim().split(/\s+/).length >= 5;
}
function compSplitGuess(c) {
    const full = (String(c.guest_name || '') + ' ' + String(c.guest_surname || '')).trim();
    const parts = full.split(COMP_MULTI_SEP).map((x) => x.trim()).filter(Boolean);
    return parts.length > 1 ? parts : [full];
}
function compSplitCoupon(id) {
    const c = compCoupons.find((x) => x.id === id);
    if (!c) return;
    taxModal('Split into one ticket per person',
        `<p style="font-size:0.88em; margin-top:0;">Entered as: <b>${escapeHtml((c.guest_name + ' ' + (c.guest_surname || '')).trim())}</b></p>
        <div class="field"><label>One person per line: Name Surname (first word = name, the rest = surname)</label>
        <textarea id="compSplitText" rows="5" style="width:100%;">${escapeHtml(compSplitGuess(c).join('\n'))}</textarea></div>
        <p style="font-size:0.8em; color:var(--ink-faint); margin-bottom:0;">Each line becomes its own guest ticket with its own code, for the same student. The old entry is removed.</p>`,
        `<button class="btn btn-outline" onclick="closeTaxModal2()">Cancel</button> <button class="btn btn-primary" onclick="compSplitCouponSave(${id})">Split</button>`);
}
async function compSplitCouponSave(id) {
    const c = compCoupons.find((x) => x.id === id);
    if (!c) return;
    const lines = String(document.getElementById('compSplitText').value || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const people = lines.map((l) => { const i = l.indexOf(' '); return { name: i < 0 ? l : l.slice(0, i).trim(), surname: i < 0 ? '' : l.slice(i + 1).trim() }; });
    if (!people.length) { alert('Write at least one person.'); return; }
    const bad = people.find((p) => p.name.length < 2 || p.surname.length < 1);
    if (bad) { alert('Every line needs a name AND a surname (an initial is fine): ' + (bad.name + ' ' + bad.surname).trim()); return; }
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const newCode = () => Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    const rows = people.map((p, i) => ({ event_id: c.event_id, student_id: c.student_id, guest_name: p.name, guest_surname: p.surname, guest_phone: i === 0 ? (c.guest_phone || null) : null, code: newCode() }));
    const ins = await supabaseClient.from('comp_coupons').insert(rows).select();
    if (ins.error) { alert('Not split: ' + ins.error.message); return; }
    const del = await supabaseClient.from('comp_coupons').delete().eq('id', id);
    if (del.error) { alert('New tickets were created but the old entry was not removed: ' + del.error.message); }
    closeTaxModal2();
    compCoupons = compCoupons.filter((x) => x.id !== id).concat(ins.data || []).sort((a, b) => a.id - b.id);
    if (compSeats) compSeats = compSeats.filter((x) => x.coupon_id !== id);
    renderCompetitionAdmin();
}
async function compDeleteCoupon(id) {
    if (!confirm('Delete this coupon?')) return;
    const { error } = await supabaseClient.from('comp_coupons').delete().eq('id', id);
    if (error) { alert('Not deleted: ' + error.message); return; }
    compCoupons = compCoupons.filter((c) => c.id !== id);
    if (compSeats) compSeats = compSeats.filter((x) => x.coupon_id !== id);   // the database removes the seat with the guest
    renderCompetitionAdmin();
}

// Adds every ACTIVE student of the other locations (Castelvetro, Mantova) to the Beginner
// category B, each location as its own fixed team ("Team Castelvetro"). New people get
// Solo + Group (untick in the list if someone only dances in the group). People who are
// already registered keep their ticks; they only get category B and the team.
function compAddLocationTeams() {
    const locs = (typeof locations !== 'undefined' ? locations : []).filter((l) => !compIsCremona(l.id));
    if (!locs.length) { alert('No other locations found (Castelvetro, Mantova).'); return; }
    const byLoc = locs.map((l) => ({ loc: l, people: students.filter((x) => x.locationId === l.id && isStudentActive(x)) }));
    const total = byLoc.reduce((n, x) => n + x.people.length, 0);
    if (!total) { alert('No active students found in ' + locs.map((l) => l.name).join(' / ') + '.'); return; }
    const lines = byLoc.map((x) => `${x.loc.name}: ${x.people.length} students → Team ${x.loc.name}`).join('\n');
    if (!confirm(`Add these students to Beginner (B)?\n\n${lines}\n\nNew people get Solo + Group (the fee is charged when you lock). Untick Solo in the list for anyone who only dances in the group.`)) return;
    return compRun(async () => {
        let order = Math.max(0, ...compTeams.map((t) => t.sort_order || 0));
        for (const { loc, people } of byLoc) {
            if (!people.length) continue;
            const name = 'Team ' + loc.name;
            let team = compTeams.find((t) => t.name === name);
            if (!team) {
                const { data, error } = await supabaseClient.from('comp_teams')
                    .insert({ event_id: compEvent.id, category: 'B', name, fixed: true, location_id: loc.id, sort_order: ++order }).select().single();
                if (error) throw error;
                team = data; compTeams.push(team);
            }
            for (const st of people) {
                const existing = compEntries.find((e) => e.student_id === st.id);
                if (existing && !existing.withdrawn) {
                    const patch = { category: 'B' };
                    if (existing.do_group) patch.team_id = team.id;
                    compCheck(await supabaseClient.from('comp_entries').update(patch).eq('id', existing.id));
                } else if (existing) {
                    compCheck(await supabaseClient.from('comp_entries').update({ withdrawn: false, kind: 'compete', do_solo: true, do_group: true, category: 'B', team_id: team.id }).eq('id', existing.id));
                } else {
                    compCheck(await supabaseClient.from('comp_entries').insert({ event_id: compEvent.id, student_id: st.id, kind: 'compete', do_solo: true, do_group: true, do_activity: false, category: 'B', team_id: team.id }));
                }
            }
        }
    });
}

// ---------- budget: income and expenses (saved in comp_events.settings.budget) ----------
// b = { p: {price per item / fixed amounts}, costs: [{l, a}], inc: [{l, a}] }. Quantities come from the
// shopping list (what is needed), the fees from the people who pay, the audience is typed in.
function compBudget() {
    const b = ((compEvent && compEvent.settings) || {}).budget || {};
    return { p: b.p || {}, costs: b.costs || [], inc: b.inc || [] };
}
function compMoney(n) { return '€' + (Math.round(n * 100) / 100).toLocaleString('en-GB', { minimumFractionDigits: 0, maximumFractionDigits: 2 }); }
function compBudgetCalc(tr) {
    const b = compBudget();
    const P = (k, d) => (b.p[k] !== undefined && b.p[k] !== '' && Number.isFinite(Number(b.p[k])) ? Number(b.p[k]) : (d || 0));
    const sh = compShopping();
    const need = (k, d) => (sh[k + '_need'] !== undefined && sh[k + '_need'] !== null && sh[k + '_need'] !== '' && Number.isFinite(Number(sh[k + '_need'])) ? Number(sh[k + '_need']) : d);
    const judges = need('judges', compListCount('judges') || 3), sponsors = need('sponsors', compListCount('sponsors')), guests = need('guests', compListCount('guests'));
    const vols = compHelpersOnly().length;
    const payers = compActiveEntries().filter((x) => compNeedsFee(x, compStudent(x.student_id))).length;
    const fee = Number((compEvent || {}).fee) || 0;
    const costRows = [
        { k: 'pt1', label: 'Largest trophies (1st)', qty: tr.tiers[0], unit: P('pt1') },
        { k: 'pt2', label: 'Medium trophies (2nd + beginners)', qty: tr.tiers[1], unit: P('pt2') },
        { k: 'pt3', label: 'Small trophies (3rd)', qty: tr.tiers[2], unit: P('pt3') },
        { k: 'ppart', label: 'Participant trophies', qty: tr.participantGuess ?? tr.people, unit: P('ppart') },
        { k: 'pextra', label: 'Extra activity trophies', qty: tr.extraOnly || 0, unit: P('pextra') },
        { k: 'pgift', label: 'Thank-you gifts (volunteers, sponsors, guests)', qty: vols + sponsors + guests, unit: P('pgift') },
        { k: 'pjudge', label: 'Judges (fee + gift, each)', qty: judges, unit: P('pjudge') },
        { k: 'pcam', label: 'Cameraman / video', qty: 1, unit: P('pcam'), single: true },
        { k: 'phall', label: 'Hall', qty: 1, unit: P('phall'), single: true }
    ].map((r) => ({ ...r, total: r.qty * r.unit }));
    const customCost = b.costs.reduce((t, x) => t + (Number(x.a) || 0), 0);
    const totalCost = costRows.reduce((t, r) => t + r.total, 0) + customCost;
    const doorPrice = P('door_price', 0), doorPeople = P('door_people');   // entry is free for everyone: only if you type a ticket price does the audience bring money
    const incRows = [
        { label: `Entry fees (${payers} paying × ${compMoney(fee)})`, total: payers * fee },
        { label: `Audience at the door (${doorPeople} × ${compMoney(doorPrice)})`, total: doorPeople * doorPrice },
        { label: 'Sponsor money', total: P('sponsor_money') }
    ];
    const customInc = b.inc.reduce((t, x) => t + (Number(x.a) || 0), 0);
    const totalInc = incRows.reduce((t, r) => t + r.total, 0) + customInc;
    // paying audience needed to cover the costs (0 = covered without the audience)
    const gap = totalCost - (totalInc - doorPeople * doorPrice);
    const breakEven = gap <= 0 ? 0 : (doorPrice > 0 ? Math.ceil(gap / doorPrice) : null);
    return { costRows, customCost, totalCost, incRows, customInc, totalInc, profit: totalInc - totalCost, breakEven, doorPrice, doorPeople, payers, fee, b };
}
function compBudgetHtml(tr) {
    const c = compBudgetCalc(tr);
    const cell = 'padding:5px 8px; border-top:1px solid var(--border-soft, #eceef4);';
    const box = 'padding:4px 6px; border-radius:6px; border:1px solid var(--border, #d7dbe6); font-size:0.95em;';
    const dis = compBusy ? 'disabled' : '';
    const num = (key, val, w) => `<input type="number" min="0" step="0.5" value="${val}" onchange="compBudgetSet('${key}', this.value)" ${dis} style="width:${w || 74}px; ${box}">`;
    const costBody = c.costRows.map((r) => `<tr><td style="${cell} font-weight:600;">${r.label}</td>
            <td style="${cell} text-align:center;">${r.single ? '' : r.qty}</td>
            <td style="${cell} text-align:center;">${num(r.k, r.unit)}</td>
            <td style="${cell} text-align:right; font-weight:700;">${compMoney(r.total)}</td></tr>`).join('');
    const lineRows = (list, kind) => list.map((x, i) => `<tr><td style="${cell}" colspan="2"><input type="text" value="${escapeHtml(x.l || '')}" placeholder="What" onchange="compBudgetLine('${kind}', ${i}, 'l', this.value)" style="width:100%; ${box}"></td>
        <td style="${cell} text-align:center;"><input type="number" step="0.5" value="${Number(x.a) || 0}" onchange="compBudgetLine('${kind}', ${i}, 'a', this.value)" style="width:74px; ${box}"></td>
        <td style="${cell} text-align:right;"><span style="cursor:pointer; color:var(--danger);" title="Remove" onclick="compBudgetLine('${kind}', ${i}, 'del')">×</span> ${compMoney(Number(x.a) || 0)}</td></tr>`).join('');
    const incBody = c.incRows.map((r) => `<tr><td style="${cell} font-weight:600;" colspan="3">${r.label}</td><td style="${cell} text-align:right; font-weight:700;">${compMoney(r.total)}</td></tr>`).join('');
    const bad = c.profit < 0;
    const sum = `<b style="color:${bad ? 'var(--danger, #dc2626)' : 'var(--success, #16a34a)'};">${bad ? 'loss ' : 'profit '}${compMoney(Math.abs(c.profit))}</b>`;
    return `<details id="compBudget" style="border:1px solid var(--border-soft, #eceef4); border-radius:var(--radius-sm); padding:8px 12px; margin-bottom:12px;">
        <summary style="cursor:pointer; font-weight:700; font-size:0.9em;">💶 Budget: income ${compMoney(c.totalInc)} − expenses ${compMoney(c.totalCost)} = ${sum}</summary>
        <div style="font-weight:800; font-size:0.85em; margin:10px 0 2px;">EXPENSES</div>
        <table style="width:100%; border-collapse:collapse; font-size:0.88em;">
            <thead><tr style="text-align:left; color:var(--ink-faint); font-size:0.82em;"><th style="padding:4px 8px;">What</th><th style="padding:4px 8px; text-align:center;">How many</th><th style="padding:4px 8px; text-align:center;">Price each (€)</th><th style="padding:4px 8px; text-align:right;">Total</th></tr></thead>
            <tbody>${costBody}${lineRows(c.b.costs, 'costs')}</tbody></table>
        <button class="btn btn-outline btn-sm" style="margin:6px 0;" onclick="compBudgetLine('costs', -1, 'add')" ${dis}>+ Add an expense (music, printing, insurance…)</button>
        <div style="text-align:right; font-weight:800; font-size:0.9em;">Total expenses ${compMoney(c.totalCost)}</div>
        <div style="font-weight:800; font-size:0.85em; margin:14px 0 2px;">INCOME</div>
        <table style="width:100%; border-collapse:collapse; font-size:0.88em;"><tbody>${incBody}${lineRows(c.b.inc, 'inc')}</tbody></table>
        <div style="display:flex; gap:14px; flex-wrap:wrap; align-items:center; margin:6px 0; font-size:0.85em;">
            <label>Audience that pays (entry is free: leave 0) ${num('door_people', c.doorPeople, 70)}</label>
            <label>Ticket price (€) ${num('door_price', c.doorPrice, 60)}</label>
            <label>Sponsor money (€) ${num('sponsor_money', Number(c.b.p.sponsor_money) || 0, 80)}</label>
            <button class="btn btn-outline btn-sm" onclick="compBudgetLine('inc', -1, 'add')" ${dis}>+ Add income</button>
        </div>
        <div style="text-align:right; font-weight:800; font-size:0.9em;">Total income ${compMoney(c.totalInc)}</div>
        <div style="margin-top:10px; padding:8px 12px; border-radius:10px; background:${bad ? '#fdecec' : '#eaf6ee'}; font-size:0.9em;">
            Result: ${sum}${c.breakEven ? ` · to cover the expenses you need about <b>${c.breakEven}</b> paying people at the door (at ${compMoney(c.doorPrice)})` : bad ? '' : ' · the expenses are covered without the audience'}
        </div>
        <div style="color:var(--ink-faint); font-size:0.78em; margin-top:6px;">Trophy numbers are the "needed" counts of the shopping list (the most you could need). Type the real prices; an empty price counts as €0. Free guests, students and small children are not counted in the audience. This is a cash estimate, not a tax calculation.</div>
    </details>`;
}
async function compBudgetSave(b) {
    const settings = { ...(compEvent.settings || {}), budget: b };
    const { error } = await supabaseClient.from('comp_events').update({ settings }).eq('id', compEvent.id);
    if (error) { alert('Not saved: ' + error.message); return; }
    compEvent.settings = settings;
    renderCompetitionAdmin();
    const d = document.getElementById('compBudget'); if (d) d.open = true;
}
function compBudgetSet(key, value) {
    const b = compBudget();
    b.p = { ...b.p, [key]: Math.max(0, Number(value) || 0) };
    return compBudgetSave(b);
}
function compBudgetLine(kind, i, field, value) {
    const b = compBudget();
    const list = (b[kind] || []).map((x) => ({ ...x }));
    if (field === 'add') list.push({ l: '', a: 0 });
    else if (field === 'del') list.splice(i, 1);
    else if (field === 'a') list[i].a = Number(value) || 0;
    else list[i].l = String(value || '').slice(0, 80);
    b[kind] = list;
    return compBudgetSave(b);
}

// ---------- CSV download (semicolon, opens in Excel; UTF-8 with BOM) ----------
function compDownloadCsv(filename, rows) {
    const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const csv = '\ufeff' + rows.map((r) => r.map(q).join(';')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
// The guest list in order: guest, who invited them, and the PHONE OF THE PERSON WHO INVITED (taken by itself from the student's record).
function compGuestRows() {
    const rows = compCoupons.slice().sort((x, y) => String((compStudent(x.student_id) || {}).name || '').localeCompare(String((compStudent(y.student_id) || {}).name || '')) || x.id - y.id);
    return rows.map((c) => {
        const st = compStudent(c.student_id) || {};
        const fam = compFamilies.find((f) => f.student_id === c.student_id);
        return { guest: (c.guest_name + ' ' + (c.guest_surname || '')).trim(), by: st.name || '', parent: st.parentName || '', phone: st.phone || '', code: fam ? fam.code : c.code, came: !!c.used_at };
    });
}
function compGuestsCsv() {
    if ((!compCoupons || !compCoupons.length) && !compWalkins.length) { alert('No guests yet.'); return; }
    const rows = [['Guest name', 'Guest surname', 'Invited by (student)', 'Phone of who invited', 'Parent name of the student', 'Family QR code', 'Came in', 'Seat']];
    compCoupons.slice().sort((x, y) => String((compStudent(x.student_id) || {}).name || '').localeCompare(String((compStudent(y.student_id) || {}).name || '')) || x.id - y.id).forEach((c) => {
        const st = compStudent(c.student_id) || {};
        const fam = compFamilies.find((f) => f.student_id === c.student_id);
        rows.push([c.guest_name, c.guest_surname || '', st.name || '', st.phone || '', st.parentName || '', fam ? fam.code : c.code, c.used_at ? 'yes' : 'no', (compSeatOfCoupon(c.id) || {}).seat || '']);
    });
    compWalkins.forEach((w) => { const st = (w.for_student_id && compStudent(w.for_student_id)) || {}; rows.push([w.name, w.surname, w.for_name + ' (walk-in)', st.phone || '', st.parentName || '', '', 'yes', '']); });
    compDownloadCsv('guests.csv', rows);
}
// ---------- seat map of the theatre (competition_seats.sql) ----------
// Platea left rows A-K, Platea right rows M-V, Galleria GA-GH = 278 seats. Rows A-C and M-O (46 seats) are kept for judges and special guests.
// The official theatre plan has two more platea rows, L (left) and Z (right), 12 seats: not sold, kept for OUR STUDENTS (not counted in the 278). With the last rows K and V also ours, 278 - 46 reserved - 14 (K, V) = 218 guest seats.
const COMP_SEAT_PL = { A: 6, B: 8, C: 9, D: 9, E: 9, F: 9, G: 9, H: 9, J: 8, K: 7, L: 6 };
const COMP_SEAT_PR = { M: 6, N: 8, O: 9, P: 9, Q: 9, R: 9, S: 9, T: 9, U: 8, V: 7, Z: 6 };
const COMP_SEAT_GAL = { GA: 16, GB: 16, GC: 16, GD: 14, GE: 12, GF: 12, GG: 13, GH: 13 };
const COMP_SEAT_GOFF = { GA: 0, GB: 0, GC: 0, GD: 0, GE: 3, GF: 3, GG: 2, GH: 2 };
const COMP_SEAT_RESERVED = ['A', 'B', 'C', 'M', 'N', 'O'];
const COMP_SEAT_STUDENTS = ['K', 'L', 'V', 'Z'];   // the last two platea rows on each side: ours (K+L left, V+Z right = 26 seats)
let compSeatSel = null;   // the seat clicked on the map, e.g. 'A-3'
function compSeatOfCoupon(couponId) { return (compSeats || []).find((x) => x.coupon_id === couponId) || null; }
function compSeatAssignment(seat) { return (compSeats || []).find((x) => x.seat === seat) || null; }
function compSeatWho(a) {
    if (a.coupon_id) { const c = (compCoupons || []).find((x) => x.id === a.coupon_id); return c ? (c.guest_name + ' ' + (c.guest_surname || '')).trim() : '?'; }
    return a.label || '?';
}
function compSeatRowHtml(name, n, rev, off) {
    const nums = [...Array(n)].map((_, i) => (rev ? n - i : i + 1));
    const reserved = COMP_SEAT_RESERVED.includes(name);
    const seats = nums.map((i) => {
        const id = name + '-' + i, a = compSeatAssignment(id);
        const stu = COMP_SEAT_STUDENTS.includes(name);
        let bg = reserved ? '#e8c36a' : stu ? '#99f6e4' : '#d4d7e0', fg = '#000', title = id + (reserved ? ' (reserved)' : stu ? ' (for our students)' : ' (free seating)');
        if (a) { bg = a.coupon_id ? '#2563eb' : '#7c3aed'; fg = '#fff'; title = id + ': ' + compSeatWho(a); }
        const sel = compSeatSel === id ? 'outline:3px solid #dc2626; outline-offset:1px;' : '';
        return `<span title="${escapeHtml(title)}" onclick="compSeatPick('${id}')" style="display:inline-block; width:20px; height:20px; border-radius:50%; background:${bg}; color:${fg}; font-size:9px; line-height:20px; text-align:center; cursor:pointer; flex:none; ${sel}">${i}</span>`;
    }).join('');
    const lab = `<span style="width:26px; font-size:0.75em; color:var(--ink-faint); flex:none; text-align:${rev ? 'left' : 'right'};">${name}</span>`;
    return `<div style="display:flex; align-items:center; gap:4px; margin:4px 0; height:22px; justify-content:${rev ? 'flex-end' : 'flex-start'}; ${off ? 'margin-left:' + off * 24 + 'px;' : ''}">${rev ? seats + lab : lab + seats}</div>`;
}
function compSeatPanelHtml() {
    if (!compSeatSel) return `<div style="font-size:0.85em; color:var(--ink-faint); margin:10px 0;">Click a seat to give it to someone.</div>`;
    const a = compSeatAssignment(compSeatSel);
    const reserved = COMP_SEAT_RESERVED.includes(compSeatSel.split('-')[0]);
    const head = `<b>Seat ${escapeHtml(compSeatSel)}</b> · ${reserved ? 'reserved for judges / special guests' : COMP_SEAT_STUDENTS.includes(compSeatSel.split('-')[0]) ? 'kept for our students' : 'free seating'}`;
    if (a) {
        return `<div style="border:1px solid var(--border-soft,#eceef4); border-radius:8px; padding:10px; margin:10px 0; font-size:0.9em;">${head}<br>
            Taken by <b>${escapeHtml(compSeatWho(a))}</b>${a.coupon_id ? ' (guest)' : ''}
            <div style="margin-top:8px;"><button class="btn btn-outline btn-sm" onclick="compSeatFree(${a.id})">Free this seat</button></div></div>`;
    }
    const seated = new Set((compSeats || []).map((x) => x.coupon_id).filter(Boolean));
    const options = (compCoupons || []).filter((c) => !seated.has(c.id))
        .sort((x, y) => (x.guest_name + ' ' + (x.guest_surname || '')).localeCompare(y.guest_name + ' ' + (y.guest_surname || '')))
        .map((c) => `<option value="${c.id}">${escapeHtml((c.guest_name + ' ' + (c.guest_surname || '')).trim())} (for ${escapeHtml((compStudent(c.student_id) || {}).name || '#' + c.student_id)})</option>`).join('');
    return `<div style="border:1px solid var(--border-soft,#eceef4); border-radius:8px; padding:10px; margin:10px 0; font-size:0.9em;">${head}
        <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin-top:8px;">
            <select id="compSeatGuest" style="padding:4px 6px; max-width:260px;"><option value="">A guest from the list…</option>${options}</select>
            <button class="btn btn-primary btn-sm" onclick="compSeatGive()">Give</button></div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin-top:8px;">
            <input id="compSeatLabel" placeholder="or write a name (judge, special guest)" style="padding:4px 6px; width:260px;">
            <button class="btn btn-primary btn-sm" onclick="compSeatGive(true)">Give</button></div></div>`;
}
function compSeatMapBody() {
    const order = (o) => Object.keys(o);
    const given = (compSeats || []).slice().sort((a, b) => a.seat.localeCompare(b.seat, undefined, { numeric: true }));
    const lg = (c, t) => `<span style="display:inline-block; width:12px; height:12px; border-radius:50%; background:${c}; margin:0 4px -1px 12px;"></span>${t}`;
    return `<div style="text-align:center;">
        <div style="width:260px; margin:4px auto 14px; padding:8px; background:#ff9a45; color:#000; border:2px solid #000; font-weight:600;">Palco (stage)</div>
        <div style="font-weight:700; margin:6px 0;">Platea</div>
        <div style="display:flex; justify-content:center; gap:34px; flex-wrap:wrap;">
            <div>${order(COMP_SEAT_PL).map((k) => compSeatRowHtml(k, COMP_SEAT_PL[k], true)).join('')}</div>
            <div>${order(COMP_SEAT_PR).map((k) => compSeatRowHtml(k, COMP_SEAT_PR[k], false)).join('')}</div></div>
        <div style="font-weight:700; margin:14px 0 6px;">Galleria</div>
        <div style="display:inline-block;">${order(COMP_SEAT_GAL).map((k) => compSeatRowHtml(k, COMP_SEAT_GAL[k], false, COMP_SEAT_GOFF[k])).join('')}</div>
        <div style="font-size:0.82em; margin-top:12px;">${lg('#e8c36a', 'Reserved (46)')}${lg('#d4d7e0', 'Free seating (218)')}${lg('#99f6e4', 'Our students, rows K, L, V, Z (26)')}${lg('#2563eb', 'Guest')}${lg('#7c3aed', 'Judge / special guest')}</div>
        </div>
        ${compSeatPanelHtml()}
        <div style="font-size:0.85em; margin-top:8px;"><b>Seats given: ${given.length}</b>${given.length ? '<br>' + given.map((a) => `<span style="display:inline-block; margin:2px 8px 2px 0;"><b>${escapeHtml(a.seat)}</b> ${escapeHtml(compSeatWho(a))}</span>`).join('') : ''}</div>`;
}
function compSeatRefresh() { document.getElementById('taxGenModalBody').innerHTML = compSeatMapBody(); }
function compSeatMapOpen() {
    if (compSeats === null) { alert('Run competition_seats.sql in Supabase first.'); return; }
    compSeatSel = null;
    taxModal('Seat map · Teatro Pontevico', compSeatMapBody(), `<button class="btn btn-primary" onclick="compSeatClose()">Close</button>`);
    document.querySelector('#taxGenericModal .modal-box').style.maxWidth = '820px';
}
function compSeatClose() {
    closeTaxModal2();
    renderCompetitionAdmin();
    const d = document.querySelector('#compAdmin details[data-guests]'); if (d) d.open = true;
}
function compSeatPick(id) { compSeatSel = id; compSeatRefresh(); }
async function compSeatGive(useLabel) {
    if (!compSeatSel) return;
    const row = { event_id: compEvent.id, seat: compSeatSel };
    if (useLabel) {
        row.label = String(document.getElementById('compSeatLabel').value || '').trim();
        if (row.label.length < 2) { alert('Write a name first.'); return; }
    } else {
        const v = Number(document.getElementById('compSeatGuest').value);
        if (!v) { alert('Choose a guest first.'); return; }
        row.coupon_id = v;
    }
    const { data, error } = await supabaseClient.from('comp_seats').insert(row).select();
    if (error) { alert('Not saved: ' + error.message); return; }
    compSeats = compSeats.concat(data || []);
    compSeatRefresh();
}
async function compSeatFree(id) {
    const { error } = await supabaseClient.from('comp_seats').delete().eq('id', id);
    if (error) { alert('Not freed: ' + error.message); return; }
    compSeats = compSeats.filter((x) => x.id !== id);
    compSeatRefresh();
}

// Guest seats: 218 GUESTS (278 - 46 reserved rows A-C/M-O - 14 seats of rows K and V kept for our students) at most (performers and helpers need no seat). Saved in comp_events.settings.capacity.
function compCapacity() { return Number(((compEvent || {}).settings || {}).capacity) || 218; }
function compParticipantsAndHelpers() { return compActiveEntries().filter((x) => x.do_solo || x.do_group || x.do_activity || x.do_volunteer).length; }
function compHallPeople() { return compCoupons ? compCoupons.length : 0; }   // only the guests take a seat
async function compSetCapacity(v) {
    const n = Math.max(1, Math.floor(Number(v) || 218));
    const settings = { ...(compEvent.settings || {}), capacity: n };
    const { error } = await supabaseClient.from('comp_events').update({ settings }).eq('id', compEvent.id);
    if (error) { alert('Not saved: ' + error.message); return; }
    compEvent.settings = settings;
    renderCompetitionAdmin();
    const d = document.querySelector('#compAdmin details[data-guests]'); if (d) d.open = true;
}

// PDF 1: the guest list to tick at the door (guest, invited by, phone of who invited, code, a box)
function compGuestsPrintPdf() {
    if (!window.jspdf) { alert('The PDF tool did not load. Reload the page and try again.'); return; }
    const list = compGuestRows();
    if (!list.length) { alert('No guests yet.'); return; }
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    const W = 210, H = 297, M = 12, ROW = 7.2;
    const NAVY = [20, 26, 58], GOLD = [201, 151, 28];
    let y = 0, page = 0;
    const head = () => {
        page++;
        doc.setFillColor(...NAVY); doc.rect(0, 0, W, 24, 'F'); doc.setFillColor(...GOLD); doc.rect(0, 24, W, 1.6, 'F');
        doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.text('Guest list · Bhangra Sway · Inter Academy Competition 2027', M, 11);
        doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); doc.setTextColor(255, 210, 150);
        doc.text('Sunday 31 January 2027 · Teatro, Pontevico · ' + list.length + ' guests · entry is free for everyone', M, 18);
        y = 32;
        doc.setFillColor(...NAVY); doc.rect(M, y - 4.6, W - 2 * M, 6.4, 'F');
        doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5);
        doc.text('#', M + 1.5, y); doc.text('GUEST', M + 10, y); doc.text('INVITED BY', M + 66, y); doc.text('PHONE OF WHO INVITED', M + 112, y); doc.text('FAMILY QR', M + 152, y); doc.text('IN', W - M - 5, y, { align: 'center' });
        y += 6.4;
    };
    head();
    const fit = (txt, w, size, bold) => { doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.setFontSize(size); let z = size; while (z > 6.5 && doc.getTextWidth(txt) > w) { z -= 0.5; doc.setFontSize(z); } };
    list.forEach((g, i) => {
        if (y + ROW > H - 14) { doc.addPage(); head(); }
        if (i % 2 === 0) { doc.setFillColor(244, 246, 252); doc.rect(M, y - 4.6, W - 2 * M, ROW, 'F'); }
        doc.setTextColor(...NAVY);
        doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.text(String(i + 1), M + 1.5, y);
        fit(g.guest, 54, 10, true); doc.text(g.guest, M + 10, y);
        fit(g.by + (g.parent ? ' (' + g.parent + ')' : ''), 44, 9, false); doc.text(g.by + (g.parent ? ' (' + g.parent + ')' : ''), M + 66, y);
        fit(g.phone || '-', 40, 9, false); doc.text(g.phone || '-', M + 112, y);
        doc.setFont('courier', 'bold'); doc.setFontSize(10); doc.text(g.code, M + 152, y);
        doc.setDrawColor(...NAVY); doc.setLineWidth(0.3); doc.rect(W - M - 8, y - 4, 5.4, 5.4);
        if (g.came) { doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.text('x', W - M - 5.3, y + 0.2, { align: 'center' }); }
        y += ROW;
    });
    const pages = doc.getNumberOfPages();
    for (let p = 1; p <= pages; p++) { doc.setPage(p); doc.setTextColor(120, 126, 150); doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.text('Page ' + p + ' of ' + pages, W - M, H - 6, { align: 'right' }); }
    doc.save('guest-list.pdf');
}

// ---------- song details: every song with song name, singer, label (a mix has many songs) ----------
// One entry per solo dancer and per team with a group song.
function compSongOwners() {
    const solos = compSolos().map((e) => ({ kind: 'solo', id: e.id, who: (compStudent(e.student_id) || {}).name || '#' + e.student_id, cat: '', team: (compTeams.find((t) => t.id === e.team_id) || {}).name || '' }));   // solo has no category
    const groups = compTeams.filter((t) => compGroupers().some((x) => x.team_id === t.id)).map((t) => ({ kind: 'group', id: t.id, who: t.name, cat: t.category || '', team: '' }));
    return solos.concat(groups).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'solo' ? -1 : 1) || a.cat.localeCompare(b.cat) || a.who.localeCompare(b.who));
}
function compTracksOf(o) { return (compTracks || []).filter((t) => t.kind === o.kind && (o.kind === 'solo' ? t.entry_id === o.id : t.team_id === o.id)); }
function compSongDetailsHtml() {
    if (compTracks === null) return '';
    const owners = compSongOwners();
    const missing = owners.filter((o) => !compTracksOf(o).length);
    const cell = 'padding:5px 8px; border-top:1px solid var(--border-soft, #eceef4); vertical-align:top;';
    const rows = owners.map((o) => {
        const tr = compTracksOf(o);
        const who = `<td style="${cell} font-weight:600;" rowspan="${Math.max(1, tr.length)}">${escapeHtml(o.who)}<div style="color:var(--ink-faint); font-weight:400; font-size:0.85em;">${o.kind === 'solo' ? 'Solo' : 'Group · Category ' + o.cat}${o.team ? ' · ' + escapeHtml(o.team) : ''}</div></td>`;
        if (!tr.length) return `<tr>${who}<td colspan="5" style="${cell} color:var(--danger); font-weight:600;">details missing</td></tr>`;
        return tr.map((t, i) => `<tr>${i === 0 ? who : ''}<td style="${cell}">${i + 1}</td><td style="${cell}">${escapeHtml(t.title)}</td><td style="${cell}">${escapeHtml(t.singer)}</td><td style="${cell}">${escapeHtml(t.label)}</td><td style="${cell}">${escapeHtml(t.part || '')}</td></tr>`).join('');
    }).join('');
    return `<details style="border:1px solid var(--border-soft, #eceef4); border-radius:var(--radius-sm); padding:8px 12px; margin-bottom:12px;">
        <summary style="cursor:pointer; font-weight:700; font-size:0.9em;">🎵 Song details (song name, singer, label): <b>${owners.length - missing.length}</b> of <b>${owners.length}</b> songs done${missing.length ? ` · <span style="color:var(--danger);">${missing.length} missing</span>` : ' ✓'}</summary>
        <div style="color:var(--ink-faint); font-size:0.8em; margin:6px 0;">Students and teams write them in the member app, under each song. A mix has one line per song. Download the list to submit it.</div>
        <button class="btn btn-outline btn-sm" onclick="compSongsCsv()" ${compTracks.length ? '' : 'disabled'}>Download the song list (CSV)</button>
        <div style="overflow-x:auto; margin-top:8px;"><table style="width:100%; border-collapse:collapse; font-size:0.88em;">
            <thead><tr style="text-align:left; color:var(--ink-faint); font-size:0.82em;"><th style="padding:4px 8px;">Who</th><th style="padding:4px 8px;">#</th><th style="padding:4px 8px;">Song name</th><th style="padding:4px 8px;">Singer</th><th style="padding:4px 8px;">Label</th><th style="padding:4px 8px;">Part of the audio</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="6" style="padding:8px; color:var(--ink-faint);">No songs yet.</td></tr>'}</tbody></table></div>
    </details>`;
}
function compSongsCsv() {
    const rows = [['Type', 'Dancer / team', 'Category', 'Team (solo)', 'Song #', 'Song name', 'Singer(s)', 'Label', 'Part of the audio']];
    compSongOwners().forEach((o) => {
        const tr = compTracksOf(o);
        if (!tr.length) rows.push([o.kind === 'solo' ? 'Solo' : 'Group', o.who, o.cat, o.team, '', '(details missing)', '', '', '']);
        tr.forEach((t, i) => rows.push([o.kind === 'solo' ? 'Solo' : 'Group', o.who, o.cat, o.team, i + 1, t.title, t.singer, t.label, t.part || '']));
    });
    compDownloadCsv('songs.csv', rows);
}

// ---------- time check: does the whole day fit 15:00 to 17:30, without breaks? ----------
// Song lengths as uploaded (else solo 3:30, group 4:30), 1 minute between performances, welcome, extras, results.
function compTimeHtml() {
    if (typeof CompScore === 'undefined') return '';
    const set = (compEvent && compEvent.settings) || {};
    const start = set.start_time || '15:00', limit = set.end_time || '17:30';
    const solos = compSolos().map((e) => Number(e.solo_song_seconds) || 210);
    const groups = compTeams.filter((t) => compGroupers().some((x) => x.team_id === t.id)).map((t) => Number(t.group_song_seconds) || 270);
    if (!solos.length && !groups.length) return '';
    const mins = CompScore.estimateMinutes({ soloSeconds: solos, groupSeconds: groups, extra: compActivities().length > 0 });
    const end = CompScore.clockPlus(start, mins);
    const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
    const over = toMin(end) - toMin(CompScore.clockPlus(limit, 0));
    const cap = Math.max(0, Math.floor((toMin(CompScore.clockPlus(limit, 0)) - toMin(start) - 5 - 15 - (compActivities().length ? 10 : 0) - groups.length * (4.5 + 1)) / (3.5 + 1)));
    return `<div style="margin:8px 0; padding:8px 12px; border-radius:10px; background:${over > 0 ? '#fdecec' : '#eaf6ee'}; font-size:0.9em;">🕒 <b>${solos.length}</b> solos + <b>${groups.length}</b> groups: about <b>${mins} min</b> (${start} → <b>${end}</b>, no breaks, 1 min between performances). ${over > 0 ? `<b style="color:var(--danger);">${over} min after ${limit}.</b> With ${groups.length} groups about <b>${cap}</b> solos fit.` : '<b style="color:var(--success);">Fits before ' + limit + '.</b>'}</div>`;
}
