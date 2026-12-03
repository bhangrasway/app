// ticketjpg.js - draws the entry ticket as a picture (JPG): logo, QR, code, seats. Used by ticket.html and by the member app.
// drawTicketJpg({ code: 'K7M2QX', qr: { n: moduleCount, dark: function (r, c) {...} }, seats: [{ seat: 'D 4', name: 'Harpreet Kaur' }] }) -> Promise<Blob|null>
window.drawTicketJpg = function (opts) {
    var code = opts.code, qrData = opts.qr, seatList = opts.seats || [];
    return new Promise(function (resolve) {
    var load = function (src) { return new Promise(function (res) { var im = new Image(); im.onload = function () { res(im); }; im.onerror = function () { res(null); }; im.src = src; }); };
    Promise.all([load('logo.png'), load('comp/partner.png')]).then(function (imgs) {
        var NAVY = '#141a3a', SOFT = '#6e7496', GOLD = '#c9971c', DGOLD = '#8c640a', W = 760;
        // dark gold for text on the light card
        var goldGrad = function (y0, y1) { var gg = x.createLinearGradient(0, y0, 0, y1); gg.addColorStop(0, '#d9a41a'); gg.addColorStop(.5, '#b8860b'); gg.addColorStop(1, '#8c640a'); return gg; };
        var cv = document.createElement('canvas'); cv.width = W; cv.height = 2600;
        var x = cv.getContext('2d');
        x.fillStyle = '#fffdf7'; x.fillRect(0, 0, W, cv.height);
        var cx = W / 2, y = 0;
        var font = function (w, px) { x.font = w + ' ' + px + 'px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif'; };
        var spaced = function (t, yy, sp, fill) {
            var widths = t.split('').map(function (ch) { return x.measureText(ch).width; });
            var total = widths.reduce(function (p, q) { return p + q; }, 0) + sp * (t.length - 1);
            var px = cx - total / 2; x.textAlign = 'left'; x.fillStyle = fill;
            t.split('').forEach(function (ch, i) { x.fillText(ch, px, yy); px += widths[i] + sp; });
        };
        var wrap = function (t, maxW) {
            var words = t.split(' '), lines = [], cur = '';
            words.forEach(function (w) { var test = cur ? cur + ' ' + w : w; if (x.measureText(test).width > maxW && cur) { lines.push(cur); cur = w; } else cur = test; });
            if (cur) lines.push(cur); return lines;
        };
        var rr = function (px, py, w, h, r) { x.beginPath(); x.moveTo(px + r, py); x.arcTo(px + w, py, px + w, py + h, r); x.arcTo(px + w, py + h, px, py + h, r); x.arcTo(px, py + h, px, py, r); x.arcTo(px, py, px + w, py, r); x.closePath(); };
        x.textBaseline = 'alphabetic';
        y = 96;
        if (imgs[0]) { x.save(); x.beginPath(); x.arc(cx, y + 76, 76, 0, Math.PI * 2); x.clip(); x.drawImage(imgs[0], cx - 76, y, 152, 152); x.restore(); }
        y += 152 + 52;
        font('900', 32); var g = goldGrad(y - 30, y + 6);
        spaced('BHANGRA SWAY', y, 10, g);
        y += 26; x.fillStyle = GOLD; x.fillRect(cx - 150, y, 110, 2); x.fillRect(cx + 40, y, 110, 2); x.save(); x.translate(cx, y + 1); x.rotate(Math.PI / 4); x.fillStyle = GOLD; x.fillRect(-6, -6, 12, 12); x.restore();
        y += 50; var tt = 'Inter Academy Bhangra Competition 2027', tp = 38; font('800', tp); while (x.measureText(tt).width > 640 && tp > 20) { tp--; font('800', tp); } x.textAlign = 'center'; x.fillStyle = NAVY; x.fillText(tt, cx, y);
        y += 40; font('400', 27); x.fillStyle = SOFT; x.fillText('Domenica 31 gennaio 2027 \u00b7 ore 15:00 \u00b7 Teatro, Pontevico', cx, y);
        y += 38; font('400', 20); spaced('IN COLLABORAZIONE CON', y, 4, SOFT);
        if (imgs[1]) { var ph = 96, pw = imgs[1].width * ph / imgs[1].height; y += 16; x.drawImage(imgs[1], cx - pw / 2, y, pw, ph); y += ph; }
        y += 34; font('800', 24); x.textAlign = 'center'; x.fillStyle = goldGrad(y - 22, y + 6); x.fillText('Punjabi Cinema Italy & G&B Entertainment', cx, y);
        // QR
        y += 36; var box = 520, pad = 24, n = qrData.n, cell = Math.floor((box - pad * 2) / n), qs = cell * n;
        rr(cx - box / 2, y, box, box, 28); x.fillStyle = '#fff'; x.fill(); x.lineWidth = 3; x.strokeStyle = '#e0d5ac'; x.stroke();
        x.fillStyle = '#000'; var ox = cx - qs / 2, oy = y + (box - qs) / 2;
        for (var r = 0; r < n; r++) for (var c2 = 0; c2 < n; c2++) if (qrData.dark(r, c2)) x.fillRect(ox + c2 * cell, oy + r * cell, cell, cell);
        y += box + 84; font('900', 68); spaced(code, y, 18, NAVY);
        // seats given to the family
        var rows = seatList;
        rows.forEach(function (row) {   // one line per guest: Name (D 4), the seat in gold
            y += 44;
            // 'D 4' (or 'Platea D 4') -> '(Platea D 4)'; galleria rows are GA-GH -> '(Galleria GB 7)'
            var raw = String(row.seat || '').replace(/^(Platea|Galleria)\s+/i, '').trim(), st = '';
            if (raw) st = '(' + (/^G[A-Z]/.test(raw) ? 'Galleria' : 'Platea') + ' ' + raw + ')';
            var nm = row.name, fs = 30, nw, sw, gap = st ? 14 : 0;
            do { font('400', fs); nw = x.measureText(nm).width; font('800', fs); sw = st ? x.measureText(st).width : 0; fs -= 1; } while (nw + gap + sw > 640 && fs > 18);
            fs += 1; var sx = cx - (nw + gap + sw) / 2;
            x.textAlign = 'left'; font('400', fs); x.fillStyle = NAVY; x.fillText(nm, sx, y);
            if (st) { font('800', fs); x.fillStyle = DGOLD; x.fillText(st, sx + nw + gap, y); }
        });
        // free entry pill
        y += 44; font('800', 25); var ft = 'Ingresso gratuito', fw = x.measureText(ft).width + 56;
        rr(cx - fw / 2, y, fw, 54, 27); x.fillStyle = '#e6f4ea'; x.fill();
        x.textAlign = 'center'; x.fillStyle = '#1b6b34'; x.fillText(ft, cx, y + 36); y += 54;
        // notes
        var notes = [['Un solo QR per tutta la famiglia.', ' Mostralo (o il codice) all\u2019ingresso.']];
        y += 26;
        notes.forEach(function (nt) {
            font('400', 23); var full = nt[0] + nt[1], lines = wrap(full, 600), done = 0;
            lines.forEach(function (ln) {
                y += 32; x.textAlign = 'left'; var lx = cx - x.measureText(ln).width / 2, pos = 0;
                var bold = Math.max(0, Math.min(ln.length, nt[0].length - done));
                font('800', 23); var bw = x.measureText(ln.slice(0, bold)).width; font('400', 23); var rw = x.measureText(ln.slice(bold)).width; lx = cx - (bw + rw) / 2;
                font('800', 23); x.fillStyle = SOFT; x.fillText(ln.slice(0, bold), lx, y);
                font('400', 23); x.fillText(ln.slice(bold), lx + bw, y); done += ln.length + 1;
            });
            y += 12;
        });
        y += 40;
        // crop to the used height and draw the gold frame
        var H = y, out = document.createElement('canvas'); out.width = W; out.height = H;
        var o = out.getContext('2d'); o.fillStyle = '#fffdf7'; o.fillRect(0, 0, W, H);
        o.drawImage(cv, 0, 0, W, H, 0, 0, W, H);
        o.save(); o.beginPath(); o.moveTo(0, 0); o.restore();
        var fr = 24; o.beginPath(); (function (px, py, w, h, r) { o.moveTo(px + r, py); o.arcTo(px + w, py, px + w, py + h, r); o.arcTo(px + w, py + h, px, py + h, r); o.arcTo(px, py + h, px, py, r); o.arcTo(px, py, px + w, py, r); o.closePath(); })(fr, fr, W - fr * 2, H - fr * 2, 44);
        o.lineWidth = 8; o.strokeStyle = GOLD; o.stroke();
        out.toBlob(function (blob) { resolve(blob); }, 'image/jpeg', 0.93);
    });
    });
};
