// ===== Bhangra Competition: scoring (shared by comp.html and the tests) =====
// Rules (agreed with the coach, see comp/manifesto.pdf):
//   * 3 judges, every criterion 1–10 with halves; a score is the judges' average.
//   * Solo = energy + technique + rhythm + expression (max 40).
//   * Group = sync + formations + energy + technique + costume (max 50).
//   * Solo and group are separate competitions (coach, 2026-11-17):
//       - Team score = the group round only, as a % (group / 50 × 100).
//       - Solo has ONE ranking for all dancers together, no category (solo total /40), 1st/2nd/3rd for dancers
//         (coach, 2026-12-03). Categories A/B only exist for the groups (teams).
//   * No special awards (Best Solo / Expression / Costume): the solo positions replace them.
//   * Option 1: exact ranking, equal scores share the position.
//     Option 2: within `gap` points of the top of the group share the position
//     (admin only, gap changeable on the day).
(function (root) {
    const SOLO_CRITERIA = ['energy', 'technique', 'rhythm', 'expression'];
    const SOLO_EXTRA = [];   // costume is no longer scored in the solo
    const GROUP_CRITERIA = ['sync', 'formations', 'energy', 'technique', 'costume'];
    const r2 = (x) => Math.round(x * 100) / 100;
    const r1 = (x) => Math.round(x * 10) / 10;

    // judges: {1:{energy:8,...}, 2:{...}} → average per criterion over the
    // judges that scored it.
    function averageCriteria(judges, criteria) {
        const out = {};
        let complete = true;
        criteria.forEach((c) => {
            const vals = Object.values(judges || {}).map((j) => j && j[c]).filter((v) => typeof v === 'number');
            if (vals.length < 3) complete = false;
            out[c] = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
        });
        return { avg: out, complete, judges: Object.keys(judges || {}).length };
    }

    function rankOption1(rows) {
        let pos = 0, prev = null;
        rows.forEach((r, i) => { if (prev === null || r.score !== prev) pos = i + 1; r.opt1 = pos; prev = r.score; });
    }
    // Groups by distance from the group's top score; positions are 1,2,3… per group.
    // Gap 0 = no gap at all: exactly the same as Option 1 (equal scores share, the next place is skipped: 1, 1, 3).
    function rankOption2(rows, gap) {
        if (!(Number(gap) > 0)) { rows.forEach((r) => { r.opt2 = r.opt1; }); return; }
        let pos = 0, top = null;
        rows.forEach((r) => { if (top === null || r2(top - r.score) > gap) { pos++; top = r.score; } r.opt2 = pos; });
    }

    // slots: [{id, kind:'solo'|'group', category, team_id, name, status}]
    // scores: {slotId: {1:{...}, 2:{...}, 3:{...}}}
    // teams: [{id, name, category}]
    // Returns { solo: { solos }, B: { teams }, A: { teams } }. Solo is one pool (the slot's category is ignored);
    // B and A only hold the teams. (B.solos / A.solos stay as empty lists so older code never breaks.)
    function computeResults({ slots, scores, teams, gap = 0 }) {
        const teamName = (id) => (id == null ? '' : (teams.find((t) => t.id === id) || {}).name || '?');
        const out = {};
        const solos = slots.filter((s) => s.kind === 'solo').map((s) => {
            const a = averageCriteria(scores[s.id], SOLO_CRITERIA.concat(SOLO_EXTRA));
            const soloTotal = r2(SOLO_CRITERIA.reduce((x, c) => x + a.avg[c], 0));
            return {
                slotId: s.id, name: s.name, teamId: s.team_id, teamName: teamName(s.team_id),
                disqualified: s.status === 'disqualified', complete: a.complete, judges: a.judges,
                soloTotal, solo100: r2(soloTotal / 40 * 100),
                expression: r2(a.avg.expression), criteria: a.avg
            };
        });
        // Solo ranking: its own positions (same tie / gap rules, on the solo %).
        const soloRanked = solos.filter((x) => !x.disqualified && x.judges > 0)
            .sort((a, b) => b.soloTotal - a.soloTotal || b.expression - a.expression);
        soloRanked.forEach((x) => { x.score = x.solo100; });
        rankOption1(soloRanked);
        rankOption2(soloRanked, gap);
        out.solo = { solos: solos.sort((a, b) => b.soloTotal - a.soloTotal || b.expression - a.expression) };
        ['B', 'A'].forEach((cat) => {
            const teamRows = teams.filter((t) => t.category === cat).map((t) => {
                const gslot = slots.find((s) => s.kind === 'group' && s.team_id === t.id);
                const g = averageCriteria(gslot ? scores[gslot.id] : {}, GROUP_CRITERIA);
                const group = r2(GROUP_CRITERIA.reduce((x, c) => x + g.avg[c], 0));
                const group100 = r2(group / 50 * 100);
                return {
                    teamId: t.id, name: t.name, group, group100, judges: g.judges,
                    score: group100,   // team = group round only
                    disqualified: !!(gslot && gslot.status === 'disqualified'),
                    complete: !!gslot && g.complete
                };
            });
            // only teams the judges have scored get a place (no scores yet = no place, not a shared 1st)
            const ranked = teamRows.filter((t) => !t.disqualified && t.judges > 0).sort((a, b) => b.score - a.score);
            rankOption1(ranked);
            rankOption2(ranked, gap);
            out[cat] = { solos: [], teams: ranked.concat(teamRows.filter((t) => !ranked.includes(t))) };
        });
        return out;
    }

    // Lottery running order for one category: shuffled, then fixed so two
    // dancers of the same team never dance one after the other (when possible).
    // A solo-only dancer (no team) counts as a team of one.
    const teamKey = (x) => (x.team_id == null ? 'solo' + x.id : String(x.team_id));
    function lotteryOrder(items, rand) {
        const rnd = rand || Math.random;
        const left = items.slice();
        for (let i = left.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [left[i], left[j]] = [left[j], left[i]]; }
        const out = [];
        while (left.length) {
            const last = out.length ? teamKey(out[out.length - 1]) : undefined;
            const counts = {};
            left.forEach((x) => { counts[teamKey(x)] = (counts[teamKey(x)] || 0) + 1; });
            // A team holding more than half of what is left must go now, or
            // it would end up dancing back to back later.
            const must = Object.keys(counts).find((k) => counts[k] * 2 > left.length && last !== k);
            let idx = must !== undefined ? left.findIndex((x) => teamKey(x) === must) : left.findIndex((x) => teamKey(x) !== last);
            if (idx < 0) idx = 0; // only one team left: nothing else possible
            out.push(left.splice(idx, 1)[0]);
        }
        return out;
    }

    // Full day (coach, 2026-12-03): ALL the solos together (one lottery, no category; a judges break every 11 if breaks are on)
    // → the extra, non-competitive activities → B groups → A groups.
    // entries: {id, do_solo, do_group, do_activity, category, team_id}
    // guests: lines "name | minutes" (guest performers). They dance right after the last solo, no break before them.
    // No breaks by default (coach, 2026-12-02: 15:00 to 17:30 without a break); pass breaks:true to get them back.
    // Codes: solos S-01, S-02 …; groups keep their category: B-01 …, A-01 …
    function buildRunningOrder({ entries, teams, rand, breakEvery = 11, guests = [], breaks = false }) {
        const slots = [];
        let pos = 1;
        const n = { A: 0, B: 0, S: 0 };
        const push = (s) => slots.push({ position: pos++, ...s });
        const code = (cat) => `${cat}-${String(++n[cat]).padStart(2, '0')}`;
        const solos = lotteryOrder(entries.filter((e) => e.do_solo), rand);
        solos.forEach((e, i) => {
            if (breaks && i > 0 && i % breakEvery === 0) push({ kind: 'break', category: null, label: 'Judges break', minutes: 5 });
            push({ kind: 'solo', category: null, entry_id: e.id, code: code('S') });
        });
        (guests || []).map((g) => String(g).split('|')).filter((p) => p[0].trim()).forEach((p) => {
            const m = parseFloat(String(p[1] || '').replace(',', '.'));
            push({ kind: 'kids', category: null, label: 'Guest performance: ' + p[0].trim(), minutes: m > 0 ? Math.round(m) : null });
        });
        if (breaks && solos.length) push({ kind: 'break', category: null, label: 'Break', minutes: 5 });
        if (entries.some((e) => e.do_activity)) {
            push({ kind: 'kids', category: null, label: 'Extra activities (not a competition)' });
            if (breaks) push({ kind: 'break', category: null, label: 'Break', minutes: 10 });
        }
        ['B', 'A'].forEach((cat, ci) => {
            const cats = teams.filter((t) => t.category === cat);
            lotteryOrder(cats.map((t) => ({ ...t, team_id: t.id })), rand)
                .forEach((t) => push({ kind: 'group', category: cat, team_id: t.id, code: code(cat) }));
            if (breaks && ci === 0 && cats.length) push({ kind: 'break', category: null, label: 'Break', minutes: 5 });
        });
        return slots;
    }

    // Trophies: one per person. Every win = a big trophy: a solo podium place, or a
    // podium place of a team (each member of the team gets one). Everyone else takes
    // one small trophy; a winner never also gets a small one.
    // results = computeResults(...); people = [{id, name}];
    // groupMembers = {teamId: [personId, ...]}; soloPerson = {slotId: personId}
    function computeTrophies({ results, option = 1, people, groupMembers, soloPerson }) {
        const pos = (r) => (option === 2 ? r.opt2 : r.opt1);
        const ord = (p) => p + ['st', 'nd', 'rd'][p - 1];
        const big = [];      // podium trophies: one per solo winner AND one for every member of a podium team
        ((results.solo || {}).solos || []).filter((x) => x.opt1 && pos(x) <= 3)
            .forEach((x) => big.push({ person: soloPerson[x.slotId], place: pos(x), why: `Solo ${ord(pos(x))}` }));
        ['B', 'A'].forEach((cat) => {
            (results[cat].teams || []).filter((t) => !t.disqualified && pos(t) <= 3)
                .forEach((t) => (groupMembers[t.teamId] || []).forEach((pid) => big.push({ person: pid, place: pos(t), why: `Group ${ord(pos(t))} (${t.name})`, beginner: cat === 'B' })));   // beginner: the certificate says the place, but the trophy is the medium one for all
        });
        // Beginner (category B) groups: EVERY member of every group gets the same trophy, a MEDIUM one, whatever the place
        // (the place is still on the results screen and on the certificate). A disqualified team gets nothing here.
        const beginner = [];
        ((results.B || {}).teams || []).filter((t) => !t.disqualified)
            .forEach((t) => (groupMembers[t.teamId] || []).forEach((pid) => beginner.push({ person: pid, teamId: t.teamId, why: `Beginner group (${t.name})` })));
        // Trophy sizes by place: 1st = largest, 2nd = medium, 3rd = small. Everybody who won nothing gets ONE
        // participant trophy (also if he did solo + group). A winner (or a beginner group member) gets no participant trophy.
        const winners = new Set(big.map((x) => x.person).concat(beginner.map((x) => x.person)));
        // Extra activity: only somebody who does ONLY the extra activity gets its trophy (the wooden shield). Whoever also dances solo/group
        // already has a trophy for that and gets nothing more for the extra activity.
        const extra = people.filter((p) => p.activity && !p.compete);
        const participant = people.filter((p) => !winners.has(p.id) && !(p.activity && !p.compete));
        const podiumTrophy = big.filter((x) => !x.beginner);   // beginner group places do not change the trophy size
        const tiers = { largest: podiumTrophy.filter((x) => x.place === 1).length, medium: podiumTrophy.filter((x) => x.place === 2).length + beginner.length, small: podiumTrophy.filter((x) => x.place === 3).length };
        return { big, beginner, certs: big, small: participant, participant, extra, tiers, people: people.length, winners: winners.size };
    }

    // How long the day lasts (minutes): welcome + every song + a changeover after each performance
    // + extra activities + guest performances + results/trophies. Unknown song lengths: solo 3:30, group 4:30.
    function estimateMinutes({ soloSeconds = [], groupSeconds = [], extra = false, guestMinutes = 0, changeoverSec = 60, welcomeMin = 5, extraMin = 10, resultsMin = 15 }) {
        const perf = soloSeconds.concat(groupSeconds);
        const dance = perf.reduce((t, x) => t + x, 0) / 60;
        const changes = perf.length * changeoverSec / 60;
        return Math.round(welcomeMin + dance + changes + (extra ? extraMin : 0) + guestMinutes + resultsMin);
    }
    // '15:00' + 142 minutes -> '17:22'
    function clockPlus(start, minutes) {
        const m = /^(\d{1,2}):(\d\d)$/.exec(String(start || '15:00')) || [0, '15', '00'];
        const t = Number(m[1]) * 60 + Number(m[2]) + Math.round(minutes);
        return String(Math.floor(t / 60) % 24).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
    }
    const api = { estimateMinutes, clockPlus, SOLO_CRITERIA, SOLO_EXTRA, GROUP_CRITERIA, computeResults, lotteryOrder, buildRunningOrder, computeTrophies, r1 };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.CompScore = api;
})(typeof window !== 'undefined' ? window : globalThis);
