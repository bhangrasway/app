// ===== Competition team builder (admin) =====
// A full-screen board: drag a person from "Not in a team" into a team, between
// teams, or back out. On a phone, tap a person, then tap the team (no dragging
// needed). Every move is saved at once. You can also add a student to the
// competition (solo / group / extra) from here.
//
// Uses the globals of competition.js and admin.html: supabaseClient, students,
// compEvent, compTeams, compEntries, compStudent, compLocationName,
// compActiveEntries, compDefaultCategory, compKindFor,
// compSongRange is not needed, escapeHtml, getBatchDisplayLabel, isStudentActive.

let compBoardOpen = false;
let compBoardCat = 'A';
let compBoardSel = null;        // entry id picked by tapping
let compBoardSearch = '';
let compBoardMsg = '';
// Parent name + age are for the coach only. Hidden by default, so a screenshot of the
// board never shows them; the switch in the top bar shows them (remembered on this device).
let compBoardDetails = (() => { try { return localStorage.getItem('comp_board_details') === '1'; } catch (e) { return false; } })();
function compBoardToggleDetails() {
    compBoardDetails = !compBoardDetails;
    try { localStorage.setItem('comp_board_details', compBoardDetails ? '1' : '0'); } catch (e) { /* ignore */ }
    renderTeamBoard();
}

function compBoardEl() {
    let el = document.getElementById('compBoard');
    if (!el) {
        el = document.createElement('div');
        el.id = 'compBoard';
        el.style.cssText = 'position:fixed; inset:0; z-index:300; background:rgba(15,20,40,0.55); display:none;';
        document.body.appendChild(el);
        const st = document.createElement('style');
        st.textContent = `
        #compBoard .cb-panel{ position:absolute; inset:2.5vh 2vw; background:var(--bg, #f6f7fb); border-radius:16px; box-shadow:0 20px 60px rgba(0,0,0,.35); display:flex; flex-direction:column; overflow:hidden; }
        #compBoard .cb-top{ display:flex; align-items:center; gap:10px; flex-wrap:wrap; padding:12px 16px; background:var(--surface, #fff); border-bottom:1px solid var(--border, #e3e6ee); }
        #compBoard .cb-body{ flex:1; display:flex; gap:14px; padding:14px; overflow:hidden; min-height:0; }
        #compBoard .cb-pool{ width:300px; flex-shrink:0; display:flex; flex-direction:column; background:var(--surface, #fff); border:1px solid var(--border, #e3e6ee); border-radius:12px; min-height:0; }
        #compBoard .cb-teams{ flex:1; overflow:auto; display:grid; grid-template-columns:repeat(auto-fill, minmax(230px, 1fr)); gap:12px; align-content:start; }
        #compBoard .cb-team{ background:var(--surface, #fff); border:2px solid var(--border, #e3e6ee); border-radius:12px; display:flex; flex-direction:column; min-height:140px; }
        #compBoard .cb-team.over, #compBoard .cb-pool.over{ border-color:var(--accent, #2563eb); background:var(--accent-soft, #eef2ff); }
        #compBoard .cb-team.pick{ border-style:dashed; border-color:var(--accent, #2563eb); cursor:pointer; }
        #compBoard .cb-head{ display:flex; align-items:center; justify-content:space-between; gap:6px; padding:8px 10px; border-bottom:1px solid var(--border-soft, #eceef4); }
        #compBoard .cb-list{ padding:8px; display:flex; flex-direction:column; gap:6px; flex:1; overflow:auto; }
        #compBoard .cb-chip{ display:flex; align-items:center; gap:8px; padding:7px 9px; border:1px solid var(--border, #e3e6ee); border-radius:9px; background:#fff; cursor:grab; user-select:none; font-size:.88em; }
        #compBoard .cb-chip:active{ cursor:grabbing; }
        #compBoard .cb-chip.sel{ outline:2px solid var(--accent, #2563eb); background:var(--accent-soft, #eef2ff); }
        #compBoard .cb-tag{ font-size:.72em; font-weight:800; padding:1px 6px; border-radius:999px; background:#eef0f6; color:#566; }
        #compBoard .cb-mini{ border:1px solid var(--border, #d7dbe6); background:#fff; border-radius:7px; padding:2px 8px; font-size:.78em; font-weight:700; cursor:pointer; }
        @media (max-width:820px){ #compBoard .cb-body{ flex-direction:column; overflow:auto; } #compBoard .cb-pool{ width:auto; max-height:42vh; } #compBoard .cb-teams{ overflow:visible; } #compBoard .cb-panel{ inset:0; border-radius:0; } }`;
        document.head.appendChild(st);
    }
    return el;
}

function compOpenBoard() {
    if (!compEvent) return;
    compBoardOpen = true; compBoardSel = null; compBoardMsg = '';
    compBoardEl().style.display = 'block';
    renderTeamBoard();
}
function compCloseBoard() {
    compBoardOpen = false;
    const el = document.getElementById('compBoard');
    if (el) el.style.display = 'none';
    if (typeof renderCompetitionAdmin === 'function') renderCompetitionAdmin();
}
// Called by competition.js after it reloads data.
function compBoardRefresh() { if (compBoardOpen) renderTeamBoard(); }

function compBoardPeople() { return compActiveEntries().filter((e) => e.do_group); }
function compBoardName(e) { return (compStudent(e.student_id) || {}).name || `#${e.student_id}`; }

function renderTeamBoard() {
    if (!compBoardOpen) return;
    const el = compBoardEl();
    const people = compBoardPeople();
    const cat = compBoardCat;
    const teams = compTeams.filter((t) => t.category === cat);
    const inCat = people.filter((e) => e.category === cat);
    const noCat = people.filter((e) => !e.category);
    const q = compBoardSearch.trim().toLowerCase();
    const pool = inCat.filter((e) => !e.team_id && (!q || (compBoardName(e) + ' ' + ((compStudent(e.student_id) || {}).parentName || '')).toLowerCase().includes(q)))
        .sort((a, b) => compBoardName(a).localeCompare(compBoardName(b)));
    const count = (c) => people.filter((e) => e.category === c).length;

    const chip = (e, teamMembers) => {
        const s = compStudent(e.student_id) || {};
        return `<div class="cb-chip ${compBoardSel === e.id ? 'sel' : ''}" draggable="true"
            ondragstart="compBoardDragStart(event, ${e.id})" onclick="event.stopPropagation(); compBoardPickChip(${e.id})">
            <span style="flex:1; min-width:0;">
                <span style="display:block; font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(compBoardName(e))}</span>
                ${compBoardDetails ? `<span style="display:block; color:var(--ink-faint, #889); font-size:.78em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(s.parentName ? 'Parent: ' + s.parentName : 'Parent: —')}${s.age != null ? ' · ' + escapeHtml(String(s.age)) + ' yrs' : ''}</span>` : ''}
            </span>
            ${e.do_solo ? '<span class="cb-tag" title="also does the solo">Solo</span>' : ''}
        </div>`;
    };
    const teamCard = (t) => {
        const members = people.filter((e) => e.team_id === t.id).sort((a, b) => compBoardName(a).localeCompare(compBoardName(b)));
        const n = members.length;
        const good = n >= 5 && n <= 7;
        return `<div class="cb-team ${compBoardSel ? 'pick' : ''}" ondragover="compBoardOver(event)" ondragleave="compBoardLeave(event)" ondrop="compBoardDrop(event, ${t.id})"
            onclick="compBoardPlaceSelected(${t.id})">
            <div class="cb-head">
                <div style="min-width:0;"><span style="font-weight:800; cursor:pointer;" onclick="event.stopPropagation(); compBoardRename(${t.id})" title="Rename">${escapeHtml(t.name)}</span>
                    ${t.fixed ? '<span class="cb-tag" title="a fixed location team">fixed</span>' : ''}</div>
                <div style="display:flex; align-items:center; gap:6px;">
                    <span style="font-weight:800; color:${good ? 'var(--success, #16a34a)' : 'var(--ink-faint, #889)'};">${n}</span>
                    <button class="cb-mini" onclick="event.stopPropagation(); compBoardDeleteTeam(${t.id})" title="Delete this team">×</button>
                </div>
            </div>
            <div class="cb-list">${members.map((e) => chip(e, members)).join('') || '<div style="color:var(--ink-faint, #99a); font-size:.82em; padding:10px 4px;">Drop people here</div>'}</div>
        </div>`;
    };

    el.innerHTML = `<div class="cb-panel">
        <div class="cb-top">
            <div style="font-weight:900; font-size:1.05em;">Team builder</div>
            <div style="display:flex; gap:6px;">${['A', 'B'].map((c) => `<button class="btn ${cat === c ? 'btn-primary' : 'btn-outline'} btn-sm" onclick="compBoardSetCat('${c}')">Category ${c} (${count(c)})</button>`).join('')}</div>
            <button class="btn btn-outline btn-sm" onclick="compBoardNewTeam()">+ New team</button>
            <span style="flex:1; color:var(--ink-soft, #667); font-size:.82em;">${compBoardSel ? 'Now tap the team to move <b>' + escapeHtml(compBoardName(compEntries.find((e) => e.id === compBoardSel) || {})) + '</b>' : 'Drag a person into a team (or tap a person, then a team).'}${compBoardMsg ? ' · ' + escapeHtml(compBoardMsg) : ''}</span>
            <button class="btn ${compBoardDetails ? 'btn-primary' : 'btn-outline'} btn-sm" onclick="compBoardToggleDetails()" title="Hidden by default so a screenshot does not show them">${compBoardDetails ? 'Parent + age: shown (hide)' : 'Parent + age: hidden (show)'}</button>
            <button class="btn btn-outline btn-sm" onclick="compBoardExportPdf()" title="A PDF with only the team names and the people names">Export teams PDF</button>
            <button class="btn btn-primary btn-sm" onclick="compCloseBoard()">Done</button>
        </div>
        <div class="cb-body">
            <div class="cb-pool" ondragover="compBoardOver(event)" ondragleave="compBoardLeave(event)" ondrop="compBoardDrop(event, null)">
                <div class="cb-head"><div style="font-weight:800;">Not in a team <span style="color:var(--ink-faint, #889); font-weight:600;">· ${pool.length}</span></div></div>
                <div style="padding:8px 8px 0;"><input type="text" placeholder="Search…" value="${escapeHtml(compBoardSearch)}" oninput="compBoardSearch = this.value; renderTeamBoard(); document.querySelector('#compBoard .cb-pool input').focus(); const i = document.querySelector('#compBoard .cb-pool input'); i.setSelectionRange(i.value.length, i.value.length);" style="width:100%; padding:7px 9px; border-radius:8px; border:1px solid var(--border, #d7dbe6); font-size:.88em;"></div>
                ${noCat.length ? `<div style="padding:8px; border-bottom:1px solid var(--border-soft, #eceef4);"><div style="font-size:.78em; font-weight:800; color:var(--danger, #dc2626); margin-bottom:4px;">No category yet: choose</div>
                    ${noCat.map((e) => `<div style="display:flex; align-items:center; gap:6px; margin-bottom:4px; font-size:.86em;"><span style="flex:1; font-weight:700;">${escapeHtml(compBoardName(e))}</span><button class="cb-mini" onclick="compBoardSetEntryCat(${e.id}, 'A')">A</button><button class="cb-mini" onclick="compBoardSetEntryCat(${e.id}, 'B')">B</button></div>`).join('')}</div>` : ''}
                <div class="cb-list" style="padding-top:8px;">${pool.map((e) => chip(e, null)).join('') || '<div style="color:var(--ink-faint, #99a); font-size:.82em; padding:10px 4px;">Everyone in this category is in a team.</div>'}</div>
                <div style="padding:10px; border-top:1px solid var(--border-soft, #eceef4);">
                    <div style="font-size:.78em; font-weight:800; margin-bottom:4px;">Add a student to the competition</div>
                    <input type="text" id="cbAddSearch" placeholder="Name…" oninput="compBoardAddList()" style="width:100%; padding:6px 8px; border-radius:7px; border:1px solid var(--border, #d7dbe6); font-size:.85em; margin-bottom:4px;">
                    <select id="cbAddSelect" style="width:100%; padding:6px 8px; border-radius:7px; border:1px solid var(--border, #d7dbe6); font-size:.85em; margin-bottom:6px;"></select>
                    <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; font-size:.84em;">
                        <label><input type="checkbox" id="cbAddSolo" checked> Solo</label>
                        <label><input type="checkbox" id="cbAddGroup" checked> Group</label>
                        <label><input type="checkbox" id="cbAddActivity"> Extra</label>
                        <button class="cb-mini" style="margin-left:auto;" onclick="compBoardAdd()">Add</button>
                    </div>
                </div>
            </div>
            <div class="cb-teams">${teams.map(teamCard).join('') || '<div style="color:var(--ink-soft, #667); padding:20px;">No teams in this category yet. Press <b>+ New team</b>.</div>'}</div>
        </div>
    </div>`;
    compBoardAddList();
}

// ---------- drag & drop / tap ----------
function compBoardDragStart(ev, id) {
    ev.dataTransfer.setData('text/plain', String(id));
    ev.dataTransfer.effectAllowed = 'move';
}
function compBoardOver(ev) { ev.preventDefault(); ev.currentTarget.classList.add('over'); }
function compBoardLeave(ev) { ev.currentTarget.classList.remove('over'); }
function compBoardDrop(ev, teamId) {
    ev.preventDefault();
    ev.currentTarget.classList.remove('over');
    const id = Number(ev.dataTransfer.getData('text/plain'));
    if (id) compBoardMove(id, teamId);
}
function compBoardPickChip(id) {
    compBoardSel = compBoardSel === id ? null : id;
    renderTeamBoard();
}
function compBoardPlaceSelected(teamId) {
    if (!compBoardSel) return;
    const id = compBoardSel; compBoardSel = null;
    compBoardMove(id, teamId);
}

// One move = one saved update. The screen changes first, and goes back with a message if the save fails.
async function compBoardMove(entryId, teamId) {
    const e = compEntries.find((x) => x.id === entryId);
    if (!e || e.team_id === (teamId || null)) { renderTeamBoard(); return; }
    const team = teamId ? compTeams.find((t) => t.id === teamId) : null;
    const prev = { team_id: e.team_id, category: e.category };
    const patch = { team_id: teamId || null };
    if (team && e.category !== team.category) patch.category = team.category;   // a person without a category takes the team's
    Object.assign(e, patch);
    compBoardMsg = 'saving…'; renderTeamBoard();
    const { error } = await supabaseClient.from('comp_entries').update(patch).eq('id', entryId);
    if (error) {
        console.error('team move failed', error);
        Object.assign(e, prev);
        compBoardMsg = 'NOT saved, try again';
    } else compBoardMsg = 'saved ✓';
    renderTeamBoard();
}

// ---------- teams ----------
async function compBoardNewTeam() {
    const mine = compTeams.filter((t) => t.category === compBoardCat);
    const suggested = `${compBoardCat}${mine.filter((t) => !t.fixed).length + 1}`;
    const name = (prompt('Name of the new team:', suggested) || '').trim();
    if (!name) return;
    if (compTeams.some((t) => t.name.toLowerCase() === name.toLowerCase())) { alert('A team with this name already exists.'); return; }
    const order = Math.max(0, ...compTeams.map((t) => t.sort_order || 0)) + 1;
    const { data, error } = await supabaseClient.from('comp_teams')
        .insert({ event_id: compEvent.id, category: compBoardCat, name, fixed: false, sort_order: order }).select().single();
    if (error) { alert('Could not create the team: ' + error.message); return; }
    compTeams.push(data);
    compBoardMsg = `team ${name} created`;
    renderTeamBoard();
}
async function compBoardRename(teamId) {
    const t = compTeams.find((x) => x.id === teamId);
    const name = (prompt('Team name:', t.name) || '').trim();
    if (!name || name === t.name) return;
    if (compTeams.some((x) => x.id !== teamId && x.name.toLowerCase() === name.toLowerCase())) { alert('A team with this name already exists.'); return; }
    const { error } = await supabaseClient.from('comp_teams').update({ name }).eq('id', teamId);
    if (error) { alert('Could not rename: ' + error.message); return; }
    t.name = name; renderTeamBoard();
}
async function compBoardDeleteTeam(teamId) {
    const t = compTeams.find((x) => x.id === teamId);
    const members = compEntries.filter((e) => e.team_id === teamId && !e.withdrawn);
    if (!confirm(`Delete team ${t.name}?${members.length ? `\n\nIts ${members.length} people go back to "Not in a team".` : ''}`)) return;
    if (members.length) {
        const { error: e1 } = await supabaseClient.from('comp_entries').update({ team_id: null }).eq('team_id', teamId);
        if (e1) { alert('Could not empty the team: ' + e1.message); return; }
        compEntries.forEach((e) => { if (e.team_id === teamId) e.team_id = null; });
    }
    const { error } = await supabaseClient.from('comp_teams').delete().eq('id', teamId);
    if (error) { alert('Could not delete: ' + error.message); return; }
    const i = compTeams.findIndex((x) => x.id === teamId); if (i >= 0) compTeams.splice(i, 1);
    renderTeamBoard();
}
function compBoardSetCat(c) { compBoardCat = c; compBoardSel = null; renderTeamBoard(); }
async function compBoardSetEntryCat(entryId, cat) {
    const e = compEntries.find((x) => x.id === entryId);
    const { error } = await supabaseClient.from('comp_entries').update({ category: cat, team_id: null }).eq('id', entryId);
    if (error) { alert('Not saved: ' + error.message); return; }
    e.category = cat; e.team_id = null; compBoardCat = cat; renderTeamBoard();
}

// ---------- add a student to the competition ----------
function compBoardAddList() {
    const sel = document.getElementById('cbAddSelect');
    if (!sel) return;
    const term = (document.getElementById('cbAddSearch').value || '').toLowerCase();
    const taken = new Set(compEntries.filter((e) => !e.withdrawn).map((e) => e.student_id));
    const list = students.filter((s) => !taken.has(s.id) && (term ? (s.name + ' ' + (s.parentName || '')).toLowerCase().includes(term) : isStudentActive(s)))
        .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 200);
    sel.innerHTML = list.map((s) => `<option value="${s.id}">${escapeHtml(studentLabel(s))}</option>`).join('') || '<option value="">No students</option>';
}
async function compBoardAdd() {
    const id = Number(document.getElementById('cbAddSelect').value);
    const solo = document.getElementById('cbAddSolo').checked, group = document.getElementById('cbAddGroup').checked, activity = document.getElementById('cbAddActivity').checked;
    if (!id) return;
    if (!(solo || group || activity)) { alert('Tick at least one: Solo, Group or Extra.'); return; }
    const s = compStudent(id);
    const existing = compEntries.find((e) => e.student_id === id);
    const category = solo || group ? compDefaultCategory(s && s.batch) : null;
    const flags = { do_solo: solo, do_group: group, do_activity: activity, kind: compKindFor(solo, group) };
    let res;
    if (existing) res = await supabaseClient.from('comp_entries').update({ withdrawn: false, ...flags, category: existing.category || category }).eq('id', existing.id).select().single();
    else res = await supabaseClient.from('comp_entries').insert({ event_id: compEvent.id, student_id: id, ...flags, category }).select().single();
    if (res.error) { alert('Not saved: ' + res.error.message); return; }
    if (existing) Object.assign(existing, res.data); else compEntries.push(res.data);
    if (category) compBoardCat = category;
    compBoardMsg = `${s ? s.name : 'student'} added`;
    renderTeamBoard();
}

if (typeof module !== 'undefined') module.exports = {};

// ---------- PDF of the teams and the solo performers: ONLY team names and people's names ----------
// No age, no parent, no phone: safe to share as it is. Colourful: every team has its own colour.
// Hall map drawn in the PDF (Teatro Pontevico): who may sit where. Same rows as the seat chooser in the member app (seatpick.js).
// Judges / special guests: Platea A-C and M-O. Our students: K, L (left) and V, Z (right). Everybody else: free for the guests.
function compDrawHallMap(doc, cx, y, d) {
    const PL = { A: 6, B: 8, C: 9, D: 9, E: 9, F: 9, G: 9, H: 9, J: 8, K: 7, L: 6 }, PR = { M: 6, N: 8, O: 9, P: 9, Q: 9, R: 9, S: 9, T: 9, U: 8, V: 7, Z: 6 };
    const GAL = { GA: 16, GB: 16, GC: 16, GD: 14, GE: 12, GF: 12, GG: 13, GH: 13 }, GOFF = { GA: 0, GB: 0, GC: 0, GD: 0, GE: 3, GF: 3, GG: 2, GH: 2 };
    const kind = (r) => ('ABCMNO'.indexOf(r) >= 0 ? 'judge' : 'KLVZ'.indexOf(r) >= 0 ? 'student' : 'guest');
    const FILL = { guest: [255, 255, 255], judge: [205, 205, 205], student: [248, 205, 160] };
    const r = d * 0.42, lab = d * 1.1, gapMid = d * 2.2;
    const sideW = 9 * d + lab;
    // stage
    const sw = sideW * 1.1;
    doc.setFillColor(246, 194, 143); doc.setDrawColor(20, 26, 58); doc.setLineWidth(0.4); doc.rect(cx - sw / 2, y, sw, d * 1.8, 'FD');
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(20, 26, 58); doc.text('STAGE / PALCO', cx, y + d * 1.15, { align: 'center' });
    y += d * 1.8 + d * 1.2;
    doc.setFontSize(9); doc.setTextColor(20, 26, 58); doc.text('PLATEA', cx, y, { align: 'center' }); y += d * 0.8;
    const seat = (row, i, px, py) => {
        const k = kind(row); doc.setFillColor(...FILL[k]); doc.setDrawColor(k === 'guest' ? 201 : 150, k === 'guest' ? 151 : 150, k === 'guest' ? 28 : 150); doc.setLineWidth(0.3); doc.circle(px, py, r, 'FD');
    };
    const rowDraw = (name, n, rev, x0, py) => {   // x0 = left edge of the seats block
        doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(110, 116, 150);
        if (rev) doc.text(name, x0 + 9 * d + lab * 0.5, py + 1, { align: 'center' }); else doc.text(name, x0 + lab * 0.5, py + 1, { align: 'center' });
        for (let i = 1; i <= n; i++) {
            const slot = rev ? (9 - n) + (i - 1) : (i - 1);   // left side lines up to the aisle (right edge), right side too (left edge)
            const px = rev ? x0 + (9 - n + (i - 1)) * d + d / 2 : x0 + lab + slot * d + d / 2;
            seat(name, i, px, py);
        }
    };
    const xl = cx - gapMid / 2 - sideW, xr = cx + gapMid / 2;
    const top = y;
    Object.keys(PL).forEach((k, idx) => rowDraw(k, PL[k], true, xl, top + idx * d + d / 2));
    Object.keys(PR).forEach((k, idx) => rowDraw(k, PR[k], false, xr, top + idx * d + d / 2));
    y = top + Object.keys(PL).length * d + d * 0.9;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(20, 26, 58); doc.text('GALLERIA', cx, y, { align: 'center' }); y += d * 0.8;
    const gw = 16 * d + lab, gx = cx - gw / 2;
    Object.keys(GAL).forEach((k, idx) => {
        const py = y + idx * d + d / 2;
        doc.setFont('helvetica', 'normal'); doc.setFontSize(6.5); doc.setTextColor(110, 116, 150); doc.text(k, gx + lab * 0.5, py + 1, { align: 'center' });
        for (let i = 1; i <= GAL[k]; i++) seat(k, i, gx + lab + (GOFF[k] + i - 1) * d + d / 2, py);
    });
    y += Object.keys(GAL).length * d + d * 0.6;
    // legend
    const items = [['guest', 'Free seating for guests (Platea D-H, J, P-U and the Galleria)'], ['judge', 'Judges and special guests (Platea A-C, M-O)'], ['student', 'Our students (Platea K, L, V, Z)']];
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5);
    items.forEach((it, i) => {
        const ly = y + i * 5.2;
        doc.setFillColor(...FILL[it[0]]); doc.setDrawColor(it[0] === 'guest' ? 201 : 150, it[0] === 'guest' ? 151 : 150, it[0] === 'guest' ? 28 : 150); doc.setLineWidth(0.3); doc.circle(cx - 62, ly - 1, 1.8, 'FD');
        doc.setTextColor(20, 26, 58); doc.text(it[1], cx - 57, ly);
    });
    return y + items.length * 5.2 + 2;
}

async function compBoardExportPdf() {
    if (!window.jspdf) { alert('The PDF tool did not load. Reload the page and try again.'); return; }
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    const W = 210, H = 297, M = 17, GAP = 6, COLW = (W - 2 * M - GAP) / 2;
    // same look as the entry ticket: ivory page, fine gold frame, navy text, dark gold for the names of the brand and partners
    const BG = [255, 253, 247], NAVY = [20, 26, 58], SOFT = [110, 116, 150], GOLD = [201, 151, 28], DGOLD = [160, 112, 10], LINE = [224, 213, 172];
    const nameOf = (e) => compBoardName(e);
    const sortNames = (l) => l.sort((a, b) => a.localeCompare(b));
    const teams = compTeams.slice().sort((a, b) => (a.category + a.name).localeCompare(b.category + b.name))
        .map((t) => ({ t, list: sortNames(compBoardPeople().filter((e) => e.team_id === t.id).map(nameOf)) })).filter((x) => x.list.length);
    const solos = sortNames(compActiveEntries().filter((e) => e.do_solo).map(nameOf));   // solo = one competition, no category
    const extras = sortNames(compActiveEntries().filter((e) => e.do_activity).map(nameOf));
    const vols = sortNames(compActiveEntries().filter((e) => e.do_volunteer).map(nameOf));
    if (!teams.length && !solos.length && !extras.length && !vols.length) { alert('There are no teams, solo performers, other performances or volunteers yet.'); return; }

    // logo (round) and partner logos as pictures
    const loadImg = (src, round, jpeg) => new Promise((res) => {
        const im = new Image();
        im.onload = () => {
            try {
                const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
                const x = c.getContext('2d');
                if (round) { x.beginPath(); x.arc(c.width / 2, c.height / 2, Math.min(c.width, c.height) / 2, 0, Math.PI * 2); x.clip(); }
                x.drawImage(im, 0, 0);
                res({ data: jpeg ? c.toDataURL('image/jpeg', 0.85) : c.toDataURL('image/png'), w: c.width, h: c.height, fmt: jpeg ? 'JPEG' : 'PNG' });
            } catch (e) { res(null); }
        };
        im.onerror = () => res(null);
        im.src = src;
    });
    const [logo, partner, picStage, picPlatea, picGalleria] = await Promise.all([loadImg('logo-comp.png', false), loadImg('comp/partner.png', false),
        loadImg('comp/teatro-palco.jpg', false, true), loadImg('comp/teatro-platea.jpg', false, true), loadImg('comp/teatro-galleria.jpg', false, true)]);

    const frame = () => {
        doc.setFillColor(...BG); doc.rect(0, 0, W, H, 'F');
        doc.setDrawColor(...GOLD); doc.setLineWidth(0.9); doc.roundedRect(7, 7, W - 14, H - 14, 5, 5, 'S');
    };
    const spaced = (txt, cx, yy, sp) => {   // letter-spaced centred text
        const ws = txt.split('').map((ch) => doc.getTextWidth(ch));
        let px = cx - (ws.reduce((p, q) => p + q, 0) + sp * (txt.length - 1)) / 2;
        txt.split('').forEach((ch, i) => { doc.text(ch, px, yy); px += ws[i] + sp; });
    };
    let y = 0;
    const fit = (txt, w, size) => { doc.setFontSize(size); let s = size; while (s > 7 && doc.getTextWidth(txt) > w) { s -= 0.5; doc.setFontSize(s); } };
    frame();
    // ---- header, like the ticket ----
    y = 16;
    if (logo) { try { doc.addImage(logo.data, 'PNG', W / 2 - 11.4, y - 0.4, 22.8, 22.8); } catch (e) { /* skip */ } }
    y += 22 + 9;
    doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.setTextColor(...DGOLD); spaced('BHANGRA SWAY', W / 2, y, 2.6);
    y += 5; doc.setDrawColor(...GOLD); doc.setLineWidth(0.5); doc.line(W / 2 - 40, y, W / 2 - 6, y); doc.line(W / 2 + 6, y, W / 2 + 40, y);
    doc.setFillColor(...GOLD); doc.triangle(W / 2, y - 1.6, W / 2 + 1.6, y, W / 2, y + 1.6, 'F'); doc.triangle(W / 2, y - 1.6, W / 2 - 1.6, y, W / 2, y + 1.6, 'F');
    y += 9;
    doc.setFont('helvetica', 'bold'); doc.setTextColor(...NAVY); fit('Inter Academy Bhangra Competition 2027', W - 2 * M - 10, 17); doc.text('Inter Academy Bhangra Competition 2027', W / 2, y, { align: 'center' });
    y += 6.5; doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.setTextColor(...SOFT);
    doc.text('Sunday 31 January 2027 · 3:00 PM · Teatro, Pontevico', W / 2, y, { align: 'center' });
    y += 8; doc.setFontSize(7.5); doc.setTextColor(...SOFT); spaced('IN COLLABORATION WITH', W / 2, y, 1.2);
    if (partner) {
        const ph = 16, pw = Math.min(70, partner.w * ph / partner.h), hh = pw === 70 ? 70 * partner.h / partner.w : ph;
        y += 2.5; try { doc.addImage(partner.data, 'PNG', W / 2 - pw / 2, y, pw, hh); } catch (e) { /* skip */ } y += hh;
    }
    y += 5.5; doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(...DGOLD); doc.text('Punjabi Cinema Italy & G&B Entertainment', W / 2, y, { align: 'center' });
    y += 8; doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.line(M, y, W - M, y);
    y += 7; doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.setTextColor(...NAVY); doc.text('Teams, solo performers, other performances and volunteers', W / 2, y, { align: 'center' });
    y += 9;

    const newPage = () => { doc.addPage(); frame(); y = 18; };
    const heading = (text) => {
        if (y + 16 > H - 14) newPage();
        doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.setTextColor(...DGOLD); doc.text(text, M, y);
        y += 2.2; doc.setDrawColor(...GOLD); doc.setLineWidth(0.5); doc.line(M, y, W - M, y);
        y += 6;
    };

    // ---- programme with the times (estimate from the song lengths: 1 min between performances) ----
    if (typeof CompScore !== 'undefined') {
        const set = (compEvent && compEvent.settings) || {};
        const start = set.start_time || '15:00';
        const perfMin = (sec) => (Number(sec) + 60) / 60;
        const soloMin = compActiveEntries().filter((e) => e.do_solo).reduce((t, e) => t + perfMin(e.solo_song_seconds || 210), 0);
        const teamMin = (cat) => teams.filter((x) => x.t.category === cat).reduce((t, x) => t + perfMin(x.t.group_song_seconds || 270), 0);
        const rows = [];
        let at = 0;
        const add = (label, mins) => { rows.push([CompScore.clockPlus(start, at), label]); at += mins; };
        add('Welcome, rules and presentation of the judges', 5);
        if (solos.length) add('Solo performances (' + solos.length + ' dancers, all together)', soloMin);
        if (extras.length) add('Other performances', 10);
        ['B', 'A'].forEach((cat) => { const n = teams.filter((x) => x.t.category === cat).length; if (n) add('Group performances · Category ' + cat + ' (' + n + ' teams)', teamMin(cat)); });
        add('Results, trophies and certificates', 15);
        rows.push([CompScore.clockPlus(start, at), 'Photos and end']);
        if (rows.length > 2) {
            if (y + 16 + rows.length * 6.5 > H - 14) newPage();
            heading('PROGRAMME');
            rows.forEach((r, i) => {
                doc.setFillColor(255, 255, 255); doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.roundedRect(M, y - 4.2, W - 2 * M, 6.2, 1.5, 1.5, 'FD');
                doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.setTextColor(...DGOLD); doc.text(r[0], M + 3, y);
                doc.setFont('helvetica', 'normal'); doc.setTextColor(...NAVY); doc.text(r[1], M + 22, y);
                y += 6.5;
            });
            doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...SOFT);
            doc.text('Times are an estimate (song lengths + 1 minute between performances) and depend on the number of entries.', M, y + 1);
            y += 9;
        }
    }

    // ---- group teams, Category B first (as on the day), then A ----
    const CAT = { A: 'Category A · Advanced and Intermediate', B: 'Category B · Beginners' };
    ['B', 'A'].forEach((cat) => {
        const list = teams.filter((x) => x.t.category === cat);
        if (!list.length) return;
        const hOf = (x) => 11 + x.list.length * 5.6 + 3;
        if (y + 16 + Math.max(...list.slice(0, 2).map(hOf)) > H - 14) newPage();   // keep the heading together with its first row of teams
        heading('GROUP TEAMS · ' + CAT[cat]);
        let col = 0, rowTop = y, rowMax = y;
        list.forEach((x) => {
            const h = 11 + x.list.length * 5.6 + 3;
            if (col === 0 && rowTop + h > H - 14) { newPage(); rowTop = y; rowMax = y; }
            const px = M + col * (COLW + GAP);
            doc.setFillColor(255, 255, 255); doc.setDrawColor(...LINE); doc.setLineWidth(0.4); doc.roundedRect(px, rowTop, COLW, h, 2.5, 2.5, 'FD');
            doc.setTextColor(...NAVY); doc.setFont('helvetica', 'bold'); fit(x.t.name, COLW - 22, 11.5); doc.text(x.t.name, px + 4, rowTop + 7);
            doc.setFontSize(9.5); doc.setTextColor(...DGOLD); doc.text(String(x.list.length), px + COLW - 4, rowTop + 7, { align: 'right' });
            doc.setDrawColor(...LINE); doc.line(px + 4, rowTop + 10, px + COLW - 4, rowTop + 10);
            doc.setFont('helvetica', 'normal');
            x.list.forEach((n, i) => {
                const ty = rowTop + 10 + 5.4 + i * 5.6;
                doc.setTextColor(...SOFT); doc.setFontSize(8); doc.text(String(i + 1), px + 4, ty);
                doc.setTextColor(...NAVY); doc.setFont('helvetica', 'normal'); fit(n, COLW - 18, 10.5); doc.text(n, px + 10, ty);
            });
            rowMax = Math.max(rowMax, rowTop + h);
            if (col === 1) { rowTop = rowMax + 4; rowMax = rowTop; col = 0; } else col = 1;
        });
        y = (col === 1 ? rowMax : rowTop) + 9;
    });

    // ---- solo performers and extra-activity people: names only ----
    const chips = (names, headText) => {
        if (y + 16 + 8 > H - 14) newPage();
        heading(headText + ' (' + names.length + ')');
        const colN = 3, cw = (W - 2 * M - 2 * 4) / colN, rh = 8;
        names.forEach((n, i) => {
            const c = i % colN, r = Math.floor(i / colN);
            if (c === 0 && r > 0 && (y + rh > H - 14)) newPage();
            const px = M + c * (cw + 4);
            doc.setFillColor(255, 255, 255); doc.setDrawColor(...LINE); doc.setLineWidth(0.4); doc.roundedRect(px, y, cw, rh - 1.5, 2, 2, 'FD');
            doc.setTextColor(...NAVY); doc.setFont('helvetica', 'normal'); fit(n, cw - 7, 10); doc.text(n, px + 3.5, y + 4.4);
            if (c === colN - 1 || i === names.length - 1) y += rh;   // y moves down only when a row is complete
        });
        y += 6;
    };
    if (solos.length) chips(solos, 'SOLO PERFORMERS (one competition, no category)');
    if (extras.length) chips(extras, 'OTHER PERFORMANCES (not a competition)');
    if (vols.length) chips(vols, 'VOLUNTEERS');

    // ---- the theatre: hall map and (if the pictures are in comp/) the stage and the views ----
    newPage();
    heading('THE THEATER · Teatro, Pontevico');
    y = compDrawHallMap(doc, W / 2, y + 2, 5.4) + 4;
    const pics = [[picStage, 'The stage'], [picPlatea, 'View from the Platea'], [picGalleria, 'View from the Galleria']].filter((x) => x[0]);
    if (pics.length) {
        const slot = (W - 2 * M - (pics.length - 1) * 4) / pics.length, MAXH = 44;
        const fitted = pics.map((x) => { const sc = Math.min(slot / x[0].w, MAXH / x[0].h); return { pic: x[0], label: x[1], w: x[0].w * sc, h: x[0].h * sc }; });
        if (y + MAXH + 8 > H - 14) newPage();
        fitted.forEach((x, i) => {
            const px = M + i * (slot + 4);
            try { doc.addImage(x.pic.data, x.pic.fmt, px, y, x.w, x.h); } catch (e) { /* skip a broken picture */ }
            doc.setDrawColor(...LINE); doc.setLineWidth(0.3); doc.roundedRect(px, y, x.w, x.h, 1.5, 1.5, 'S');
            doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...SOFT); doc.text(x.label, px, y + x.h + 4);
        });
    }

    // footer on every page
    const pages = doc.getNumberOfPages();
    for (let p = 1; p <= pages; p++) {
        doc.setPage(p);
        doc.setTextColor(...SOFT); doc.setFont('helvetica', 'normal'); doc.setFontSize(8);
        doc.text('Bhangra Sway · Inter Academy Bhangra Competition 2027', M, H - 11);
        doc.text('Page ' + p + ' of ' + pages, W - M, H - 11, { align: 'right' });
    }
    doc.save('teams-and-solos.pdf');
}
