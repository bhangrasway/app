// seatpick.js - the seat chooser of the member app: the student picks the seat of each parent / guest.
// Platea D-H, J (left) and P-U (right) and the whole Galleria can be picked. The first three rows (A-C, M-O: judges,
// special guests) and the last two rows on each side (K, L, V, Z: our students) are shown but cannot be taken.
// Seats already taken by somebody else are greyed out. Texts come from i18n.js through t().
(function () {
    var PL = { A: 6, B: 8, C: 9, D: 9, E: 9, F: 9, G: 9, H: 9, J: 8, K: 7, L: 6 };
    var PR = { M: 6, N: 8, O: 9, P: 9, Q: 9, R: 9, S: 9, T: 9, U: 8, V: 7, Z: 6 };
    var GAL = { GA: 16, GB: 16, GC: 16, GD: 14, GE: 12, GF: 12, GG: 13, GH: 13 };
    var GOFF = { GA: 0, GB: 0, GC: 0, GD: 0, GE: 3, GF: 3, GG: 2, GH: 2 };
    var OK_ROWS = 'D E F G H J P Q R S T U GA GB GC GD GE GF GG GH'.split(' ');
    var SEAT = 22, GAP = 3;   // px

    // 'D-5' -> 'Platea · fila D · posto 5'
    window.seatLabel = function (seat) {
        var p = String(seat || '').split('-'), row = p[0] || '', num = p[1] || '';
        var zone = /^G[A-Z]$/.test(row) ? t('mv2_seat_galleria') : t('mv2_seat_platea');
        return zone + ' · ' + t('mv2_seat_row') + ' ' + row + ' · ' + t('mv2_seat_num') + ' ' + num;
    };

    // a theatre picture that is missing disappears; when none is left the whole picture strip (with its title) goes
    window.spkPicGone = function (img) {
        var fig = img.parentNode, row = fig.parentNode;
        fig.remove();
        if (!row.children.length) { var box = document.getElementById('spkPics'); if (box) box.innerHTML = ''; }
    };

    function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }

    // o = { taken: ['D-5', ...], current: 'D-6' | null, onPick: function (seat) }
    window.openSeatPicker = function (o) {
        var taken = {}; (o.taken || []).forEach(function (s) { taken[s] = true; });
        var current = o.current || null, sel = null;
        var old = document.getElementById('seatPickOverlay'); if (old) old.remove();

        var seatHtml = function (row, i) {
            var id = row + '-' + i, ok = OK_ROWS.indexOf(row) >= 0, mine = id === current;
            var st = 'width:' + SEAT + 'px;height:' + SEAT + 'px;border-radius:50%;flex:none;font-size:10px;line-height:' + SEAT + 'px;text-align:center;box-sizing:border-box;';
            if (!ok) return '<span style="' + st + 'border:1px dashed #cbd0dc;color:#cbd0dc;">' + i + '</span>';
            if (taken[id] && !mine) return '<span style="' + st + 'background:#e5e7eb;color:#9ca3af;">×</span>';
            return '<span data-seat="' + id + '" class="spk" style="' + st + 'background:' + (mine ? '#16a34a' : '#2563eb') + ';color:#fff;cursor:pointer;font-weight:700;">' + i + '</span>';
        };
        var rowHtml = function (row, n, rev, off) {
            var nums = []; for (var i = 1; i <= n; i++) nums.push(rev ? n - i + 1 : i);
            var seats = nums.map(function (i) { return seatHtml(row, i); }).join('');
            var lab = '<span style="width:24px;font-size:11px;color:#6b7280;flex:none;text-align:' + (rev ? 'left' : 'right') + ';">' + row + '</span>';
            return '<div style="display:flex;align-items:center;gap:' + GAP + 'px;margin:' + GAP + 'px 0;justify-content:' + (rev ? 'flex-end' : 'flex-start') + ';' + (off ? 'margin-left:' + off * (SEAT + GAP) + 'px;' : '') + '">' + (rev ? seats + lab : lab + seats) + '</div>';
        };
        var map = '<div id="spkMap" style="display:inline-block;text-align:center;">' +
            '<div style="width:46%;margin:2px auto 12px;padding:7px;background:#ff9a45;color:#000;border:2px solid #000;font-weight:700;font-size:13px;">' + esc(t('mv2_seat_stage')) + '</div>' +
            '<div style="font-weight:800;margin:4px 0;">' + esc(t('mv2_seat_platea')) + '</div>' +
            '<div style="display:flex;justify-content:center;gap:22px;"><div>' + Object.keys(PL).map(function (k) { return rowHtml(k, PL[k], true); }).join('') + '</div>' +
            '<div>' + Object.keys(PR).map(function (k) { return rowHtml(k, PR[k], false); }).join('') + '</div></div>' +
            '<div style="font-weight:800;margin:16px 0 4px;">' + esc(t('mv2_seat_galleria')) + '</div>' +
            '<div style="display:inline-block;">' + Object.keys(GAL).map(function (k) { return rowHtml(k, GAL[k], false, GOFF[k]); }).join('') + '</div></div>';
        var dot = function (bg, extra) { return '<span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:' + bg + ';' + (extra || '') + 'margin:0 4px -1px 10px;"></span>'; };
        var legend = '<div style="font-size:12px;color:#374151;margin:12px 0 4px;">' + dot('#2563eb') + esc(t('mv2_seat_free')) + dot('#e5e7eb') + esc(t('mv2_seat_taken')) + dot('#16a34a') + esc(t('mv2_seat_chosen')) + dot('transparent', 'border:1px dashed #9ca3af;') + esc(t('mv2_seat_na')) + '</div>';

        var ov = document.createElement('div');
        ov.id = 'seatPickOverlay';
        ov.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(15,19,48,.65);display:flex;align-items:flex-end;justify-content:center;';
        ov.innerHTML = '<div style="background:#fff;color:#111827;width:100%;max-width:640px;max-height:94vh;border-radius:18px 18px 0 0;display:flex;flex-direction:column;">' +
            '<div style="display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid #e5e7eb;"><b style="font-size:1.05em;">' + esc(t('mv2_seat_title')) + '</b>' +
            '<button id="spkClose" style="border:0;background:#f3f4f6;border-radius:10px;width:34px;height:34px;font-size:18px;cursor:pointer;">×</button></div>' +
            '<div style="padding:8px 12px 0;font-size:12px;color:#6b7280;">' + esc(t('mv2_seat_hint')) + '</div>' +
            '<div id="spkScroll" style="overflow:auto;padding:8px 8px 4px;text-align:center;touch-action:pan-x pan-y pinch-zoom;flex:1;"><div id="spkPics"></div>' + map + legend + '</div>' +
            '<div style="padding:12px 16px;border-top:1px solid #e5e7eb;display:flex;align-items:center;gap:10px;justify-content:space-between;">' +
            '<div id="spkSel" style="font-weight:700;font-size:0.95em;min-height:1.3em;"></div>' +
            '<button id="spkOk" disabled style="border:0;border-radius:12px;padding:11px 20px;font-weight:800;font-size:1em;background:#2563eb;color:#fff;opacity:.45;cursor:pointer;">' + esc(t('mv2_seat_confirm')) + '</button></div></div>';
        document.body.appendChild(ov);

        // pictures of the theatre (comp/teatro-palco.jpg, teatro-platea.jpg, teatro-galleria.jpg): the stage and the views.
        // The view of the zone of the chosen seat gets a gold frame. A picture that is not there simply does not show. Tap one to enlarge it.
        var DIR = window.SEATPICK_PIC_DIR || 'comp/';
        var paintPics = function (zone) {
            var el = document.getElementById('spkPics'); if (!el) return;
            var list = [['palco', 'mv2_seat_pic_stage'], ['platea', 'mv2_seat_pic_platea'], ['galleria', 'mv2_seat_pic_galleria']];
            el.innerHTML = '<div style="font-weight:800;font-size:12px;margin:2px 0 4px;color:#374151;">' + esc(t('mv2_seat_pic_title')) + '</div>' +
                '<div style="display:flex;gap:6px;margin-bottom:6px;">' + list.map(function (p) {
                    return '<figure style="flex:1;min-width:0;margin:0;"><img data-pic="' + p[0] + '" src="' + DIR + 'teatro-' + p[0] + '.jpg" alt="" loading="lazy" onerror="spkPicGone(this)" style="width:100%;height:68px;object-fit:cover;border-radius:8px;display:block;cursor:zoom-in;border:' + (p[0] === zone ? '3px solid #c9971c' : '1px solid #e5e7eb') + ';">' +
                        '<figcaption style="font-size:10.5px;color:#6b7280;margin-top:3px;text-align:center;' + (p[0] === zone ? 'font-weight:800;color:#8c640a;' : '') + '">' + esc(t(p[1])) + '</figcaption></figure>';
                }).join('') + '</div>';
        };
        paintPics(null);
        document.getElementById('spkScroll').addEventListener('click', function (e) {
            var im = e.target.closest ? e.target.closest('img[data-pic]') : null;
            if (!im) return;
            var big = document.createElement('div');
            big.style.cssText = 'position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.88);display:flex;align-items:center;justify-content:center;padding:12px;cursor:zoom-out;';
            big.innerHTML = '<img src="' + im.src + '" style="max-width:100%;max-height:100%;border-radius:10px;">';
            big.onclick = function () { big.remove(); };
            document.body.appendChild(big);
        });

        // make the whole map fit the screen width (phones); pinch to zoom is still possible
        var m = document.getElementById('spkMap');
        var fit = function () {
            var w = document.getElementById('spkScroll').clientWidth - 16, nat = m.scrollWidth;
            m.style.zoom = nat > w ? Math.max(0.62, w / nat) : 1;
        };
        fit();
        var showSel = function () {
            document.getElementById('spkSel').textContent = sel ? window.seatLabel(sel) : '';
            paintPics(sel ? (/^G[A-Z]-/.test(sel) ? 'galleria' : 'platea') : null);
            var b = document.getElementById('spkOk'); b.disabled = !sel; b.style.opacity = sel ? '1' : '.45';
        };
        if (current) { sel = current; showSel(); }
        var close = function () { ov.remove(); };
        document.getElementById('spkClose').onclick = close;
        ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
        document.getElementById('spkScroll').addEventListener('click', function (e) {
            var el = e.target.closest ? e.target.closest('.spk') : null;
            if (!el) return;
            Array.prototype.forEach.call(document.querySelectorAll('.spk'), function (n) { n.style.background = '#2563eb'; n.style.outline = ''; });
            sel = el.getAttribute('data-seat');
            el.style.background = '#16a34a'; el.style.outline = '3px solid #86efac';
            showSel();
        });
        document.getElementById('spkOk').onclick = function () { if (!sel) return; var s = sel; close(); o.onPick(s); };
    };
})();
