// ============================================================================
// fatture.js — admin.html only (fatture_xml.sql).
//
// Builds the FatturaPA XML (FPR12, privato, CodiceDestinatario 0000000) for
// a recharge, with exactly the structure of the studio's own fattura that
// AdE accepted (8/26): RF19, one line, Natura N2.2, no DatiBollo, no
// DatiPagamento, Causale only if switched on in settings. Plus the studio's
// own PDF (jsPDF, laid out like AdE's PDF), and the register (Fatture tab).
//
// Nothing is sent to AdE: the user downloads the XML and uploads it in
// "Fatture e Corrispettivi", then marks the result here. The student sees
// the PDF in member.html only once it's marked Accettata.
//
// Relies on admin.html globals at call time (never at load time):
// supabaseClient, students, v2CreditTransactions, escapeHtml, icon,
// iconLabel, getStudentAnagrafica, publishMemberDoc, MEMBER_DOCS_BUCKET,
// TAX_BUCKET, formatLocalDate, isStudentActive, writeStudentWithSchemaFallback,
// currentViewingStudentId, renderStudentViewModal, and window.Anagrafica.
// ============================================================================

let fattureList = [];
let fatturaSettings = null;
let fattureMissing = false;

const FATTURA_STATUS = {
    created: { label: 'Created', badge: 'badge-neutral', hint: 'XML created, not uploaded to AdE yet' },
    uploaded: { label: 'Uploaded to AdE', badge: 'badge-warning', hint: 'Uploaded in «Fatture e Corrispettivi», waiting for the outcome' },
    accepted: { label: 'Accepted', badge: 'badge-success', hint: 'AdE outcome: «Consegnata», or «Mancata consegna» / «Impossibilità di recapito» (normal for private persons: the fattura is valid)' },
    rejected: { label: 'Rejected', badge: 'badge-danger', hint: 'AdE outcome: «Scartata». Correct it and resend with the same number and date' }
};
const REGIME_LABELS = {
    RF19: 'Regime forfettario (art.1, c.54-89, L. 190/2014)',
    RF01: 'Ordinario',
    RF02: 'Contribuenti minimi (art.1, c.96-117, L. 244/07)',
    RF18: 'Altro'
};
const NATURA_LABELS = {
    'N1': 'Escluse ex art. 15 del DPR 633/72',
    'N2.1': 'Non soggette ad IVA ai sensi degli artt. da 7 a 7-septies del DPR 633/72',
    'N2.2': 'Non soggette - altri casi',
    'N3.6': 'Non imponibili - altre operazioni',
    'N4': 'Esenti',
    'N5': 'Regime del margine / IVA non esposta in fattura',
    'N7': 'IVA assolta in altro stato UE'
};

// ---------- loading ----------
async function loadFattureData() {
    try {
        const [{ data: st, error: e1 }, { data: rows, error: e2 }] = await Promise.all([
            supabaseClient.from('fattura_settings').select('*').eq('id', 1).maybeSingle(),
            supabaseClient.from('fatture').select('*').is('deleted_at', null).order('anno', { ascending: false }).order('numero', { ascending: false })
        ]);
        if (e1 || e2) throw (e1 || e2);
        fatturaSettings = st || {};
        fattureList = rows || [];
        fattureMissing = false;
        // fatture_todo.sql run? (it adds invoice_from — the «Invoice payments from» setting)
        const { error: e3 } = await supabaseClient.from('fattura_skips').select('transaction_id').limit(1);
        fatturaTodoReady = !e3;
        // fatture_old_payments.sql run? (old payments of 2026 in the Fatture tab)
        const { data: os, error: e4 } = await supabaseClient.from('fattura_old_skips').select('payment_key');
        oldPaymentsReady = !e4;
        fattureOldSkips = new Set((os || []).map((r) => r.payment_key));
        setTimeout(checkXmlUploads, 1500);
    } catch (e) {
        console.error('Fatture not available (has fatture_xml.sql been run?):', e);
        fattureMissing = true;
        fattureList = [];
        fatturaSettings = null;
    }
}

let fatturaTodoReady = false;     // fatture_todo.sql run
let fattureTodoView = 'todo';      // 'todo' | 'done'
const FATTURE_FROM_DEFAULT = '2025-09-29'; // P.IVA start; editable in Impostazioni

// ---------- small helpers ----------
// Imposta di bollo: fatture without IVA (forfettario) above €77.47 carry a €2
// bollo, declared in the XML (virtual, paid quarterly via AdE / F24 2521-2524).
// The studio pays it: no extra line, the total stays what the student paid.
const BOLLO_SOGLIA = 77.47;
function fatturaNeedsBollo(f) { return Number(f && f.importo) > BOLLO_SOGLIA; }
function fmtNumeroFattura(f) { return `${f.numero}/${String(f.anno).slice(-2)}`; }
// A nota di credito (TD04) is a row of fatture too, with a positive importo:
// it counts as minus in every total.
function fatturaIsNc(f) { return !!f && f.tipo_documento === 'TD04'; }
function fatturaSign(f) { return fatturaIsNc(f) ? -1 : 1; }
function fatturaCancelledBy(f) { return f && f.annullata_da ? fattureList.find((x) => x.id === f.annullata_da) || null : null; }
function money2(n) { return (Math.round(Number(n || 0) * 100) / 100).toFixed(2); }
function moneyIt(n) { return money2(n).replace('.', ','); }
function plainIt(n) { // 30 -> "30", 30.5 -> "30,5" (AdE PDF shows the unit price like this)
    const v = Math.round(Number(n || 0) * 100) / 100;
    return String(v).replace('.', ',');
}
function dateIt(d) { const [y, m, dd] = String(d).slice(0, 10).split('-'); return `${dd}.${m}.${y}`; }
function fatturaExtraIds(f) { return Array.isArray(f && f.extra_transaction_ids) ? f.extra_transaction_ids.map(Number) : []; }
function fatturaForTransaction(txId) {
    return fattureList.find((f) => !fatturaIsNc(f) && (f.transaction_id === txId || fatturaExtraIds(f).includes(txId))) || null;
}
// A student's fatture: their own, plus a shared one (siblings) covering one of their payments.
function fattureOfStudent(studentId) {
    return fattureList.filter((f) => f.student_id === studentId || fatturaExtraIds(f).some((id) => {
        const t = v2CreditTransactions.find((x) => x.id === id);
        return t && t.student_id === studentId;
    }));
}

// ---- One payment (cash or bonifico) for several students (payment_group) ----
// Every share of the bonifico, oldest id first (or just the payment itself).
function paymentGroupRows(t) {
    if (!t) return [];
    if (!t.payment_group) return [t];
    return v2CreditTransactions.filter((x) => x.payment_group === t.payment_group && !x.deleted_at && x.type === 'recharge')
        .sort((a, b) => a.id - b.id);
}
function paymentGroupTotal(t) { return paymentGroupRows(t).reduce((sum, x) => sum + Number(x.amount || 0), 0); }
// Who this payment's fattura would go to (the parent for a minor).
function recipientCfForPayment(t) {
    const st = students.find((x) => x.id === t.student_id);
    try {
        const cf = st && fatturaRecipientFor(st, fatturaDateForPayment(t)).recipient_cf;
        return String(cf || '').trim().toUpperCase() || `tx${t.id}`;
    } catch (e) { return `tx${t.id}`; }
}
// The shares that go on ONE fattura with this payment: same bonifico, same
// recipient CF (siblings → the same parent), not invoiced yet. A friend or an
// adult brother has another CF, so he gets his own fattura.
function fatturaBundleFor(t) {
    if (!t.payment_group) return [t];
    const cf = recipientCfForPayment(t);
    return paymentGroupRows(t).filter((x) => x.id === t.id || (!fatturaForTransaction(x.id) && recipientCfForPayment(x) === cf));
}
function paymentShareText(rows) {
    return rows.map((x) => `${(students.find((st) => st.id === x.student_id) || {}).name || '?'} €${moneyIt(x.amount)}`).join(' + ');
}

// «16.10 €5,00 + 17.10 €40,00»: the payments one fattura covers.
function joinedPaymentsText(rows) {
    return rows.map((x) => `${dateIt(String(x.created_at).slice(0, 10)).slice(0, 5)} €${moneyIt(x.amount)}`).join(' + ');
}
// Every payment a fattura covers (its own + extra_transaction_ids), oldest first.
function fatturaPayments(f) {
    const ids = [f.transaction_id, ...fatturaExtraIds(f)];
    return v2CreditTransactions.filter((t) => ids.includes(t.id))
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

// 🔒 A payment with a fattura (any status except rejected — a draft XML too)
// can't be edited or deleted. The database enforces the same (payment_lock.sql).
function paymentLock(t) {
    if (!t || t.type !== 'recharge' || !t.id) return null;
    const f = fatturaForTransaction(t.id);
    if (!f || f.status === 'rejected') return null;
    const nr = fmtNumeroFattura(f);
    return {
        f,
        msg: fatturaIsDone(f) ? `🔒 Invoiced (${nr}): amount and date can't change (only the payment method can).`
            : `🔒 XML ${nr} made. Delete that draft fattura first to change this payment.`
    };
}

function daysBetween(a, b) {
    return Math.round((Date.parse(String(b).slice(0, 10) + 'T12:00:00Z') - Date.parse(String(a).slice(0, 10) + 'T12:00:00Z')) / 86400000);
}
// Fattura date for a payment: the payment date while the payment is at most
// 12 days old and not before the year's last fattura, otherwise today
// (numbers and dates must go in order; the last fattura is never after today).
const FATTURA_PAYMENT_DATE_DAYS = 12;
const FATTURA_DEADLINE_DAYS = 12;
function fatturaDateForPayment(tx, today) {
    today = today || formatLocalDate(new Date());
    const paid = String(tx.created_at).slice(0, 10);
    if (daysBetween(paid, today) > FATTURA_PAYMENT_DATE_DAYS) return today;
    const last = lastFatturaDate(Number(paid.slice(0, 4)));
    return last && paid < last ? today : paid;
}

// Two fatture to the same person on the same day that together pass €77.47
// look like a split to avoid the €2 bollo — never allowed. (Old payments
// get today's date, so the backlog is spread one per person per day.)
function bolloSplitRisk(d) {
    const cf = String(d.recipient_cf || '').trim().toUpperCase();
    const date = String(d.data_fattura || '').slice(0, 10);
    if (!cf || !date) return null;
    const same = fattureList.filter((f) => f.id !== d.id && f.status !== 'rejected'
        && String(f.data_fattura).slice(0, 10) === date && String(f.recipient_cf || '').trim().toUpperCase() === cf);
    if (!same.length) return null;
    const total = same.reduce((sum, f) => sum + Number(f.importo || 0), Number(d.importo || 0));
    if (total <= BOLLO_SOGLIA) return null;
    const who = `${d.recipient_nome || ''} ${d.recipient_cognome || ''}`.trim() || cf;
    const when = date === formatLocalDate(new Date()) ? 'today' : `on ${dateIt(date)}`;
    return {
        same, total,
        msg: `Already a fattura to ${who} ${when} (${same.map((f) => `${fmtNumeroFattura(f)}, €${moneyIt(f.importo)}`).join('; ')}). `
            + `Together it would be €${moneyIt(total)}, above €77,47 (bollo). Make this one tomorrow or later.`
    };
}
// The fattura a payment would get right now: date, recipient and the split check.
// If the payment date clashes with a fattura of that day, today is tried instead.
function planFatturaForPayment(tx, s) {
    const today = formatLocalDate(new Date());
    const build = (date) => {
        const d = { data_fattura: date, importo: Number(tx.amount), ...fatturaRecipientFor(s, date) };
        return { d, risk: bolloSplitRisk(d) };
    };
    let plan = build(fatturaDateForPayment(tx, today));
    if (plan.risk && plan.d.data_fattura !== today) {
        const alt = build(fatturaDateForPayment({ created_at: today }, today));
        if (!alt.risk) plan = alt;
    }
    return plan;
}

// Fatture and note di credito are numbered apart (as on the AdE site).
function fatturaTipo(f) { return (f && f.tipo_documento) || 'TD01'; }
function nextFatturaNumber(anno, tipo = 'TD01') {
    const nums = fattureList.filter((f) => f.anno === anno && fatturaTipo(f) === tipo).map((f) => f.numero);
    const fromSettings = tipo === 'TD01' && fatturaSettings && Number(fatturaSettings.start_year) === anno ? Number(fatturaSettings.start_number) || 1 : 1;
    return Math.max(fromSettings, nums.length ? Math.max(...nums) + 1 : 1);
}
function lastFatturaDate(anno, exceptId) {
    const ds = fattureList.filter((f) => f.anno === anno && f.id !== exceptId && fatturaTipo(f) === 'TD01').map((f) => String(f.data_fattura).slice(0, 10));
    return ds.length ? ds.sort().pop() : null;
}
// 5-char progressivo for the file name / ProgressivoInvio. Encodes year,
// number and revision, so a corrected resend of a rejected fattura gets a
// new file name (AdE refuses a file name it has already received).
function fatturaProgressivo(f) {
    // a nota di credito takes numbers from 25,000 on: its 1/26 ≠ the fattura's 1/26
    const n = (f.anno % 100) * 500000 + ((fatturaIsNc(f) ? 25000 : 0) + f.numero) * 10 + ((f.revision || 0) % 10);
    return n.toString(36).toUpperCase().padStart(5, '0');
}
function fatturaFileName(st, f) { return `IT${st.partita_iva || st.codice_fiscale}_${fatturaProgressivo(f)}.xml`; }
// AdE wants the same name format for a ZIP (IT<code>_<5 chars>.zip) and a
// progressivo no XML ever used. Fatture use 0…49,999,999 (year 99 at most);
// a ZIP takes 50,000,000 + minutes since 2026 → a new one each minute, to ~2045.
function fatturaZipFileName(st) {
    const minutes = Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 60000);
    return `IT${st.partita_iva || st.codice_fiscale}_${(50000000 + minutes).toString(36).toUpperCase().padStart(5, '0')}.zip`;
}

function validatePartitaIva(piva) {
    const p = String(piva || '').replace(/\s/g, '');
    if (!/^\d{11}$/.test(p)) return false;
    let sum = 0;
    for (let i = 0; i < 11; i += 1) {
        let d = Number(p[i]);
        if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
        sum += d;
    }
    return sum % 10 === 0;
}

// Latin-1 only (what SdI accepts), XML-escaped.
function xmlText(s) {
    const latin = String(s ?? '').normalize('NFC').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
        .split('').map((ch) => (ch.charCodeAt(0) <= 255 ? ch : (ch.normalize('NFD')[0].charCodeAt(0) <= 255 ? ch.normalize('NFD')[0] : ''))).join('');
    return latin.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// ---------- validation ----------
function fatturaSettingsProblems(st) {
    const A = window.Anagrafica;
    const p = [];
    if (!st) return ['fattura settings missing'];
    if (!st.denominazione && (!st.nome || !st.cognome)) p.push("studio's first and last name (or company name)");
    if (!validatePartitaIva(st.partita_iva)) p.push("studio's partita IVA");
    if (!A.validateCodiceFiscale(st.codice_fiscale).valid && !validatePartitaIva(st.codice_fiscale)) p.push("studio's codice fiscale");
    if (!st.indirizzo) p.push("studio's street");
    if (!/^\d{5}$/.test(String(st.cap || ''))) p.push("studio's CAP (postcode)");
    if (!st.comune) p.push("studio's comune (town)");
    if (!/^[A-Z]{2}$/.test(String(st.provincia || ''))) p.push("studio's provincia");
    if (!st.natura) p.push('natura IVA');
    return p;
}
// { problems (block), warnings (confirm) } for a fattura's own data.
function fatturaDataChecks(f, { manual } = {}) {
    const A = window.Anagrafica;
    const problems = [];
    const warnings = [];
    if (!f.recipient_nome || !f.recipient_cognome) problems.push("The recipient's first and last name are required.");
    const cfv = A.validateCodiceFiscale(f.recipient_cf);
    if (!cfv.valid) problems.push("Recipient's codice fiscale: " + cfv.reason + '.');
    else if (A.cfMatchesName(f.recipient_cf, f.recipient_nome, f.recipient_cognome) === false) {
        warnings.push(A.cfMatchesName(f.recipient_cf, f.recipient_cognome, f.recipient_nome)
            ? 'First and last name look swapped compared to the codice fiscale.'
            : "The codice fiscale doesn't match the first and last name.");
    }
    if (!manual || [f.recipient_via, f.recipient_cap, f.recipient_comune].some(Boolean)) {
        const av = A.validateAddress({ via: f.recipient_via, civico: f.recipient_civico, cap: f.recipient_cap, comune: f.recipient_comune, provincia: f.recipient_provincia });
        av.problems.forEach((x) => problems.push('Address: ' + x + '.'));
        av.warnings.forEach((x) => warnings.push('Address: ' + x + '.'));
    }
    if (!(Number(f.importo) > 0)) problems.push('The amount must be more than zero.');
    if (!f.descrizione) problems.push('The description is required.');
    if (!f.data_fattura) problems.push('The date is required.');
    else if (f.data_fattura > formatLocalDate(new Date())) problems.push("The date can't be in the future.");
    if (!(f.numero >= 1)) problems.push('Invalid fattura number.');
    return { problems, warnings };
}

// ---------- XML ----------
function buildFatturaXml(st, f) {
    const cedenteAnagrafica = st.denominazione
        ? `<Denominazione>${xmlText(st.denominazione)}</Denominazione>`
        : `<Nome>${xmlText(st.nome)}</Nome><Cognome>${xmlText(st.cognome)}</Cognome>`;
    const idTrasmittente = String(st.codice_fiscale || st.partita_iva).toUpperCase();
    const sede = (via, civico, cap, comune, prov) =>
        `<Sede><Indirizzo>${xmlText(via)}</Indirizzo>${civico ? `<NumeroCivico>${xmlText(civico)}</NumeroCivico>` : ''}<CAP>${xmlText(cap)}</CAP><Comune>${xmlText(comune)}</Comune>${prov ? `<Provincia>${xmlText(prov)}</Provincia>` : ''}<Nazione>IT</Nazione></Sede>`;
    const importo = money2(f.importo);
    const causale = st.include_causale && st.causale ? `<Causale>${xmlText(String(st.causale).slice(0, 200))}</Causale>` : '';
    const orig = fatturaIsNc(f) ? fattureList.find((x) => x.id === f.collegata_id) : null;
    const rifNorm = st.riferimento_normativo ? `<RiferimentoNormativo>${xmlText(String(st.riferimento_normativo).slice(0, 100))}</RiferimentoNormativo>` : '';
    return '<?xml version="1.0" encoding="UTF-8"?>'
        + '<ns2:FatturaElettronica xmlns:ns2="http://ivaservizi.agenziaentrate.gov.it/docs/xsd/fatture/v1.2" versione="FPR12">'
        + '<FatturaElettronicaHeader>'
        + '<DatiTrasmissione>'
        + `<IdTrasmittente><IdPaese>IT</IdPaese><IdCodice>${xmlText(idTrasmittente)}</IdCodice></IdTrasmittente>`
        + `<ProgressivoInvio>${fatturaProgressivo(f)}</ProgressivoInvio>`
        + '<FormatoTrasmissione>FPR12</FormatoTrasmissione>'
        + '<CodiceDestinatario>0000000</CodiceDestinatario>'
        + '</DatiTrasmissione>'
        + '<CedentePrestatore><DatiAnagrafici>'
        + `<IdFiscaleIVA><IdPaese>IT</IdPaese><IdCodice>${xmlText(st.partita_iva)}</IdCodice></IdFiscaleIVA>`
        + `<CodiceFiscale>${xmlText(String(st.codice_fiscale).toUpperCase())}</CodiceFiscale>`
        + `<Anagrafica>${cedenteAnagrafica}</Anagrafica>`
        + `<RegimeFiscale>${xmlText(st.regime_fiscale || 'RF19')}</RegimeFiscale>`
        + '</DatiAnagrafici>'
        + sede(st.indirizzo, st.numero_civico, st.cap, st.comune, st.provincia)
        + '</CedentePrestatore>'
        + '<CessionarioCommittente><DatiAnagrafici>'
        + `<CodiceFiscale>${xmlText(String(f.recipient_cf).toUpperCase())}</CodiceFiscale>`
        + `<Anagrafica><Nome>${xmlText(f.recipient_nome)}</Nome><Cognome>${xmlText(f.recipient_cognome)}</Cognome></Anagrafica>`
        + '</DatiAnagrafici>'
        + sede(f.recipient_via, f.recipient_civico, f.recipient_cap, f.recipient_comune, f.recipient_provincia)
        + '</CessionarioCommittente>'
        + '</FatturaElettronicaHeader>'
        + '<FatturaElettronicaBody>'
        + '<DatiGenerali><DatiGeneraliDocumento>'
        + `<TipoDocumento>${fatturaIsNc(f) ? 'TD04' : 'TD01'}</TipoDocumento><Divisa>EUR</Divisa>`
        + `<Data>${String(f.data_fattura).slice(0, 10)}</Data>`
        + `<Numero>${fmtNumeroFattura(f)}</Numero>`
        + (fatturaNeedsBollo(f) ? '<DatiBollo><BolloVirtuale>SI</BolloVirtuale><ImportoBollo>2.00</ImportoBollo></DatiBollo>' : '')
        + `<ImportoTotaleDocumento>${importo}</ImportoTotaleDocumento>`
        + causale
        + '</DatiGeneraliDocumento>'
        + (orig ? `<DatiFattureCollegate><IdDocumento>${fmtNumeroFattura(orig)}</IdDocumento><Data>${String(orig.data_fattura).slice(0, 10)}</Data></DatiFattureCollegate>` : '')
        + '</DatiGenerali>'
        + '<DatiBeniServizi>'
        + '<DettaglioLinee><NumeroLinea>1</NumeroLinea>'
        + `<Descrizione>${xmlText(String(f.descrizione).slice(0, 1000))}</Descrizione>`
        + `<PrezzoUnitario>${importo}</PrezzoUnitario><PrezzoTotale>${importo}</PrezzoTotale>`
        + `<AliquotaIVA>0.00</AliquotaIVA><Natura>${xmlText(st.natura || 'N2.2')}</Natura>`
        + '</DettaglioLinee>'
        + `<DatiRiepilogo><AliquotaIVA>0.00</AliquotaIVA><Natura>${xmlText(st.natura || 'N2.2')}</Natura>`
        + `<ImponibileImporto>${importo}</ImponibileImporto><Imposta>0.00</Imposta>${rifNorm}</DatiRiepilogo>`
        + '</DatiBeniServizi>'
        + '</FatturaElettronicaBody>'
        + '</ns2:FatturaElettronica>';
}

// ---------- PDF (laid out like AdE's own PDF of the same fattura) ----------
function buildFatturaPdf(st, f) {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    const L = 10, R = 200;
    const latin = (s) => String(s ?? '').split('').map((ch) => (ch.charCodeAt(0) <= 255 ? ch : ' ')).join('');
    const font = (style, size) => { doc.setFont('courier', style); doc.setFontSize(size); };
    const line = (y, w) => { doc.setLineWidth(w || 0.5); doc.line(L, y, R, y); };

    // Cedente (top right)
    const cedenteName = st.denominazione ? String(st.denominazione).toUpperCase() : `${String(st.cognome || '').toUpperCase()}, ${String(st.nome || '').toUpperCase()}`;
    font('bold', 10);
    let y = 16;
    const head = doc.splitTextToSize(latin(`${cedenteName} - C.F. ${String(st.codice_fiscale || '').toUpperCase()} - P.IVA ${st.partita_iva || ''} (IT)`), 140);
    doc.text(head, 60, y); y += head.length * 4.5 + 1.5;
    font('bold', 7); doc.text('Regime fiscale:', 60, y);
    font('normal', 7); doc.text(latin(REGIME_LABELS[st.regime_fiscale] || st.regime_fiscale || ''), 84, y); y += 5;
    font('bold', 8); doc.text('Sede:', 60, y);
    font('normal', 8);
    doc.text(latin(`${st.indirizzo || ''}${st.numero_civico ? ', ' + st.numero_civico : ''} - ${st.cap || ''} ${st.comune || ''} (${st.provincia || ''} - IT)`), 70, y);
    y += 7;
    doc.setLineDashPattern([0.5, 0.8], 0); doc.setLineWidth(0.3); doc.line(60, y, R, y); doc.setLineDashPattern([], 0);
    y += 7; line(y, 0.6);

    // Fattura / numero / data (left) + cessionario (right)
    const top = y;
    font('bolditalic', fatturaIsNc(f) ? 12 : 14);
    doc.text(fatturaIsNc(f) ? 'Nota di credito' : 'Fattura', 40, top + 10, { align: 'center' });
    font('bolditalic', 14);
    doc.text(`Numero: ${fmtNumeroFattura(f)}`, 40, top + 16, { align: 'center' });
    doc.text(dateIt(f.data_fattura), 40, top + 22, { align: 'center' });
    font('bolditalic', 9); doc.text('Cessionario/committente', 88, top + 7);
    font('bold', 10);
    const cess = doc.splitTextToSize(latin(`${f.recipient_cognome}, ${f.recipient_nome} - C.F. ${String(f.recipient_cf).toUpperCase()}`), 112);
    doc.text(cess, 88, top + 11.5);
    let cy = top + 11.5 + cess.length * 4.5 + 2;
    font('bold', 8); doc.text('Sede:', 88, cy);
    font('normal', 8);
    const sedeTxt = doc.splitTextToSize(latin(`${f.recipient_via || ''}${f.recipient_civico ? ', ' + f.recipient_civico : ''} - ${f.recipient_cap || ''} ${f.recipient_comune || ''} (${f.recipient_provincia || ''} - IT)`), 102);
    doc.text(sedeTxt, 98, cy);
    cy += sedeTxt.length * 3.6;
    y = Math.max(top + 28, cy + 4);
    line(y, 0.6);

    // Line table
    y += 7;
    font('bolditalic', 6.5);
    doc.text('Descrizione', 14, y);
    doc.text('Quantità', 96, y);
    doc.text('Prezzo', 126, y - 1.5, { align: 'right' }); doc.text('unitario', 126, y + 1, { align: 'right' });
    doc.text('Sconto/Magg.', 130, y);
    doc.text('Ritenuta', 150, y);
    doc.text('I.V.A.', 168, y);
    doc.text('Importo', R, y, { align: 'right' });
    y += 8;
    font('bold', 9);
    doc.text('1', L, y);
    const descr = doc.splitTextToSize(latin(f.descrizione), 82);
    doc.text(descr, 13, y);
    font('normal', 8.5);
    doc.text(plainIt(f.importo), 126, y, { align: 'right' });
    doc.text('0,00%', 176, y, { align: 'right' });
    doc.text(moneyIt(f.importo), R, y, { align: 'right' });
    y += descr.length * 4 + 0.5;
    font('bolditalic', 6.5); doc.text('Natura:', 14, y);
    font('normal', 6.5); doc.text(latin(NATURA_LABELS[st.natura] || st.natura || ''), 24, y);
    y += 14; line(y, 0.6);

    // Dati di riepilogo
    y += 10;
    font('bolditalic', 9); doc.text('Dati di riepilogo', L, y);
    y += 9;
    font('bolditalic', 6.5);
    doc.text('Aliquota', L, y);
    doc.text('Natura', 70, y, { align: 'right' });
    doc.text('Esigibilità', 92, y - 1.5, { align: 'right' }); doc.text('IVA', 92, y + 1, { align: 'right' });
    doc.text('Spese accessorie', 104, y);
    doc.text('Arrotondamento', 136, y);
    doc.text('Imponibile', 172, y, { align: 'right' });
    doc.text('Imposta', R, y, { align: 'right' });
    y += 8;
    font('bold', 8); doc.text('0,00%', L, y);
    font('normal', 8);
    const natTxt = doc.splitTextToSize(latin(NATURA_LABELS[st.natura] || st.natura || ''), 42);
    doc.text(natTxt, 70, y - 1, { align: 'right' });
    doc.text(moneyIt(f.importo), 172, y, { align: 'right' });
    doc.text('0,00', R, y, { align: 'right' });
    y += Math.max(natTxt.length * 3.5, 4) + 10;

    if (st.include_causale && st.causale) {
        line(y, 0.6);
        y += 8;
        font('bolditalic', 9); doc.text('Causale', L, y);
        font('normal', 8);
        const caus = doc.splitTextToSize(latin(st.causale), 130);
        doc.text(caus, 40, y + 2);
        y += caus.length * 3.6 + 8;
    }
    doc.setLineWidth(0.5); doc.line(L, y, R, y); doc.line(L, y + 1, R, y + 1);

    // TOTALE box
    y += 9;
    doc.setLineWidth(0.4); doc.rect(105, y, 95, 15);
    font('bolditalic', 9); doc.text('TOTALE', 128, y + 7);
    font('bolditalic', 12); doc.text(moneyIt(f.importo), 182, y + 7.3, { align: 'right' });
    font('bolditalic', 6.5); doc.text('(EUR)', 183, y + 7.3);
    if (fatturaNeedsBollo(f)) {
        font('italic', 7.5);
        doc.text('Imposta di bollo assolta in modo virtuale ai sensi del D.M. 17/06/2014: \u20ac 2,00', R, y + 22, { align: 'right' });
    }

    if (st.pdf_footer) {
        font('italic', 7);
        doc.text(doc.splitTextToSize(latin(st.pdf_footer), 180), 105, 287, { align: 'center' });
    }
    return doc;
}

function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function downloadFatturaXml(id) {
    const f = fattureList.find((x) => x.id === id);
    if (!f || !f.xml) { alert('This fattura has no XML file (added by hand).'); return; }
    const name = f.file_name || `fattura_${f.numero}_${f.anno}.xml`;
    const blob = new Blob([f.xml], { type: 'application/xml' });
    if (f.status === 'created') xmlPendingAdd(f.id);
    // Phone (above all the iPhone home-screen app, where a plain download can
    // silently do nothing): the Share / Download menu of pdfview.js, so the XML
    // can be saved in Files and then uploaded on AdE. Computer: download as always.
    const phone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (phone && typeof openFileSmart === 'function') { openFileSmart({ name, getBlob: async () => blob }); return; }
    downloadBlob(blob, name);
}
// ---------- «Did you upload it to AdE?» ----------
// Downloading an XML, switching to the AdE site and coming back: on a phone the
// admin page is often reloaded meanwhile and the fattura window is gone. The
// downloaded-but-not-confirmed XMLs are kept in localStorage, and on return (or
// after a reload) the admin asks which ones were uploaded.
const XML_PENDING_KEY = 'bs_xml_pending';
const XML_ASK_AFTER_MS = 20000;   // not right after the download
let xmlAskOpen = false;
function xmlPendingRead() {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(XML_PENDING_KEY) || '[]'); } catch (e) {}
    // keep only XMLs still «created» (not uploaded/accepted/deleted), max 7 days
    return list.filter((x) => x && x.id && Date.now() - x.at < 7 * 86400000
        && fattureList.some((f) => f.id === x.id && f.status === 'created'));
}
function xmlPendingWrite(list) {
    try { localStorage.setItem(XML_PENDING_KEY, JSON.stringify(list)); } catch (e) {}
}
function xmlPendingAdd(id) {
    const list = xmlPendingRead().filter((x) => x.id !== id);
    list.push({ id, at: Date.now() });
    xmlPendingWrite(list);
}
function xmlPendingRemove(id) {
    xmlPendingWrite(xmlPendingRead().filter((x) => x.id !== id));
}
function checkXmlUploads() {
    if (xmlAskOpen || fattureMissing) return;
    if (document.getElementById('fatturaModal')?.style.display === 'flex') return;
    if (document.getElementById('taxGenericModal')?.style.display === 'flex') return;
    const list = xmlPendingRead();
    xmlPendingWrite(list); // pruned
    if (!list.some((x) => Date.now() - x.at >= XML_ASK_AFTER_MS)) return;
    renderXmlAsk();
}
function renderXmlAsk() {
    const list = xmlPendingRead();
    if (!list.length) { if (xmlAskOpen) { xmlAskOpen = false; closeTaxModal2(); } refreshFattureViews(); return; }
    xmlAskOpen = true;
    const hhmm = (t) => new Date(t).toTimeString().slice(0, 5);
    const rows = list.map((x) => {
        const f = fattureList.find((y) => y.id === x.id);
        return `
        <div style="border:1px solid var(--border); border-radius:var(--radius-sm); padding:10px 12px; margin-bottom:8px; font-size:0.86em;">
            <div><b>${fmtNumeroFattura(f)}</b> · ${dateIt(f.data_fattura)} · ${escapeHtml(`${f.recipient_cognome}, ${f.recipient_nome}`)} · <b>€${moneyIt(f.importo)}</b></div>
            <div style="color:var(--ink-faint); margin-top:2px;">${escapeHtml(f.file_name || '')} · XML downloaded at ${hhmm(x.at)}</div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:8px;">
                <button class="btn btn-success btn-sm" onclick="xmlAskAnswer(${f.id}, true)">${iconLabel('check-circle', 'Uploaded', 13)}</button>
                <button class="btn btn-outline btn-sm" onclick="xmlAskAnswer(${f.id}, false)">Not yet</button>
                <button class="btn btn-outline btn-sm" onclick="downloadFatturaXml(${f.id})">${iconLabel('download', 'XML again', 13)}</button>
            </div>
        </div>`;
    }).join('');
    taxModal('Did you upload these to AdE?',
        `<p style="font-size:0.85em; color:var(--ink-soft); margin-top:0;">You downloaded these XML files. If you're not sure, check on AdE: «Fatture e Corrispettivi» → «Monitoraggio» → «Fatture emesse»: the file name is the same as here.</p>${rows}`,
        `<button class="btn btn-outline" style="margin-left:auto;" onclick="xmlAskLater()">Ask me later</button>`);
}
async function xmlAskAnswer(id, uploaded) {
    xmlPendingRemove(id);
    if (uploaded) await setFatturaStatus(id, 'accepted', true);
    renderXmlAsk();
}
function xmlAskLater() {
    xmlAskOpen = false;
    closeTaxModal2();
}
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') setTimeout(checkXmlUploads, 600);
});

async function downloadFatturaPdf(id) {
    const f = fattureList.find((x) => x.id === id);
    if (!f) return;
    const name = `Fattura_${f.numero}-${String(f.anno).slice(-2)}_${f.recipient_cognome || ''}.pdf`.replace(/\s+/g, '_');
    if (f.manual_pdf_path) {
        const { data, error } = await supabaseClient.storage.from(TAX_BUCKET).download(f.manual_pdf_path);
        if (error) { alert('Could not download the PDF: ' + error.message); return; }
        downloadBlob(data, name);
        return;
    }
    downloadBlob(buildFatturaPdf(fatturaSettings, f).output('blob'), name);
}

// Opens the PDF in a new tab (the list's quick "PDF" button) instead of
// downloading it: the uploaded AdE PDF when there is one, else ours.
async function openFatturaPdf(id) {
    const f = fattureList.find((x) => x.id === id);
    if (!f) return;
    openFileSmart({ // pdfview.js: new tab on the computer, Apri/Condividi/Scarica on the phone
        name: `Fattura_${f.numero}-${String(f.anno).slice(-2)}_${f.recipient_cognome || ''}.pdf`.replace(/\s+/g, '_'),
        getBlob: async () => {
            if (f.manual_pdf_path) {
                const { data, error } = await supabaseClient.storage.from(TAX_BUCKET).download(f.manual_pdf_path);
                if (error) throw error;
                return new Blob([data], { type: 'application/pdf' });
            }
            return buildFatturaPdf(fatturaSettings, f).output('blob');
        }
    });
}

// ---------- student PDF publishing (only while Accettata) ----------
async function publishFatturaPdf(f) {
    if (!f.student_id) return null; // no student = no member portal to show it in
    let blob;
    if (f.manual_pdf_path) {
        const { data, error } = await supabaseClient.storage.from(TAX_BUCKET).download(f.manual_pdf_path);
        if (error) throw error;
        blob = data;
    } else {
        blob = buildFatturaPdf(fatturaSettings, f).output('blob');
    }
    return publishMemberDoc(blob, 'pdf');
}
// Never in the student's portal: a nota di credito, a cancelled fattura, and a
// fattura made now for an old payment (today's date on a months-old payment
// would only confuse them; it stays in the admin's register).
function fatturaHiddenFromStudent(f) {
    return fatturaIsNc(f) || !!f.annullata_da || fatturaMadeForOldPayment(f);
}
// Made now («Make fattura» in Old payments) for a payment of the old system
function fatturaMadeForOldPayment(f) { return !!f && f.source !== 'manual' && fatturaOldKeys(f).length > 0; }
// «old record · paid on …» under such a fattura in the student's list
function fatturaOldRecordNote(f) {
    if (!fatturaMadeForOldPayment(f)) return '';
    const d = fatturaOldPaymentDate(f);
    return `<div style="font-size:0.85em; color:var(--ink-faint);">${fatturaOldRecordLabel(f)} · not shown to the student</div>`;
}
// «old record (04/05/2026)»: the old payment's date when known
function fatturaOldRecordLabel(f) {
    const d = fatturaOldPaymentDate(f);
    return `<b>old record</b>${d ? ` (${formatShortDate(d)})` : ''}`;
}
async function unpublishFatturaPdf(f) {
    if (!f.pdf_token) return;
    await supabaseClient.storage.from(MEMBER_DOCS_BUCKET).remove([f.pdf_token]);
}

// quick = the one-tap "Caricata su AdE ✓" (no confirm): every uploaded XML so
// far has been accepted, so uploading = Accettata. If AdE ever says "Scartata",
// switch it to Scartata from the fattura and correct it.
async function setFatturaStatus(id, status, quick) {
    const f = fattureList.find((x) => x.id === id);
    if (!f || f.status === status) return;
    if (status === 'accepted' && !quick && !confirm(`Mark fattura ${fmtNumeroFattura(f)} as ACCEPTED?\n\nOnly if AdE shows «Consegnata», or «Mancata consegna» / «Impossibilità di recapito» (normal for private persons: the fattura is valid).\nThe student will see the PDF in their portal.`)) return;
    if (status === 'rejected' && !confirm(`Mark fattura ${fmtNumeroFattura(f)} as REJECTED («Scartata»)?\n\nThen you can correct it and download the new XML with the same number and date.`)) return;
    const update = { status, status_updated_at: new Date().toISOString() };
    try {
        if (status === 'accepted') {
            if (!fatturaHiddenFromStudent(f)) update.pdf_token = await publishFatturaPdf(f);
        } else if (f.status === 'accepted' && f.pdf_token) {
            await unpublishFatturaPdf(f);
            update.pdf_token = null;
        }
    } catch (e) {
        alert("Could not prepare the student's PDF: " + (e?.message || e));
        return;
    }
    const { error } = await supabaseClient.from('fatture').update(update).eq('id', id);
    if (error) { alert('Could not save the status: ' + error.message); return; }
    Object.assign(f, update);
    refreshFattureViews();
    if (!quick || document.getElementById('fatturaModal')?.style.display === 'flex') openFatturaView(id);
}

// ---------- old fatture from the removed Reports tab (tax_records) ----------
// Each old entry (date + "Tax File No" + PDF) is imported into the register
// one by one: prefilled from the student, the admin checks it against the
// PDF and types the amount. legacy_payment_id (fatture_import.sql) prevents
// a second import of the same entry.
function legacyFattureToImport(studentId) {
    if (typeof taxRecordsCache === 'undefined') return [];
    const imported = new Set(fattureList.map((f) => f.legacy_payment_id).filter(Boolean));
    const out = [];
    Object.keys(taxRecordsCache).forEach((sid) => {
        if (studentId && Number(sid) !== studentId) return;
        const s = students.find((x) => x.id === Number(sid));
        (taxRecordsCache[sid].payments || []).forEach((p) => {
            if (!p || !p.id || imported.has(p.id)) return;
            out.push({ student: s || null, studentId: Number(sid), payment: p });
        });
    });
    return out.sort((a, b) => String(b.payment.date || '').localeCompare(String(a.payment.date || '')));
}
// "9/26", "n. 9/2026", "9-26", "9" -> { numero, anno }
function parseLegacyNumero(taxFileNo, date) {
    const t = String(taxFileNo || '');
    const m = t.match(/(\d{1,5})\s*[\/\-]\s*(\d{2,4})/);
    const yearFromDate = Number(String(date || '').slice(0, 4)) || new Date().getFullYear();
    if (m) {
        const y = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
        return { numero: Number(m[1]), anno: y };
    }
    const n = t.match(/\d{1,5}/);
    return { numero: n ? Number(n[0]) : null, anno: yearFromDate };
}
function openLegacyImport(studentId, paymentId) {
    if (!fatturaFeatureReady()) return;
    const item = legacyFattureToImport(studentId).find((x) => x.payment.id === paymentId);
    if (!item) return;
    const p = item.payment;
    const date = String(p.date || formatLocalDate(new Date())).slice(0, 10);
    const parsed = parseLegacyNumero(p.taxFileNo, date);
    const base = item.student ? fatturaRecipientFor(item.student, date) : {
        recipient_type: 'student', recipient_nome: '', recipient_cognome: '', recipient_cf: '',
        recipient_via: '', recipient_civico: '', recipient_cap: '', recipient_comune: '', recipient_provincia: '',
        descrizione: (fatturaSettings && fatturaSettings.descrizione_adulti) || 'corso di danza'
    };
    fatturaDraft = {
        mode: 'manual', student_id: item.student ? item.student.id : null, transaction_id: null, source: 'manual',
        data_fattura: date, anno: parsed.anno || Number(date.slice(0, 4)), numero: parsed.numero || '', importo: '', revision: 0,
        ...base,
        legacy: { paymentId: p.id, pdfPath: p.pdfPath || '', publicToken: p.publicToken || '', taxFileNo: p.taxFileNo || '' }
    };
    openFatturaModalShell('Import fattura from the old archive', `${item.student ? item.student.name : 'Unknown student'} · ${dateIt(date)} · Tax File No: ${p.taxFileNo || '—'}`);
    renderFatturaForm();
}

// Permanently delete an old Tax Records entry the admin doesn't want in the
// register (wrong details): the record, its PDF, and the copy the student
// could see in their portal.
async function deleteLegacyFattura(studentId, paymentId) {
    const rec = getTaxRecord(studentId);
    const p = (rec.payments || []).find((x) => x.id === paymentId);
    if (!p) return;
    const s = students.find((x) => x.id === studentId);
    if (!confirm(`Permanently delete the old fattura ${p.taxFileNo || ''} of ${p.date ? dateIt(p.date) : '—'}${s ? ' (' + s.name + ')' : ''}?\n\nIts PDF and the copy the student can see are deleted too. This can't be undone.`)) return;
    try {
        if (p.pdfPath) await supabaseClient.storage.from(TAX_BUCKET).remove([p.pdfPath]);
        if (p.publicToken) await supabaseClient.storage.from(MEMBER_DOCS_BUCKET).remove([`${p.publicToken}.pdf`]);
    } catch (e) { console.error('Could not remove old fattura files:', e); }
    rec.payments = (rec.payments || []).filter((x) => x.id !== paymentId);
    taxRecordsCache[String(studentId)] = rec;
    await _upsertTaxRecord(studentId, rec);
    refreshFattureViews();
}

// ---------- the fattura modal ----------
let fatturaDraft = null; // { mode: 'create'|'manual'|'correct', ...row fields }

function openFatturaModalShell(title, subtitle) {
    document.getElementById('fatturaModalTitle').textContent = title;
    document.getElementById('fatturaModalSubtitle').textContent = subtitle || '';
    document.getElementById('fatturaModal').style.display = 'flex';
}
function closeFatturaModal() {
    document.getElementById('fatturaModal').style.display = 'none';
    fatturaDraft = null;
}
function fatturaFeatureReady() {
    if (fattureMissing) { alert('Fatture are not active yet: run fatture_xml.sql in Supabase, then refresh the page.'); return false; }
    return true;
}

// Recipient fields for a student on a date: the parent for a minor (age
// from the codice fiscale), the student otherwise.
function fatturaRecipientFor(s, onDate, forceType) {
    const A = window.Anagrafica;
    const an = getStudentAnagrafica(s);
    const minor = A.isMinorOnDate(an.cf, s.age, onDate);
    const type = forceType || (minor ? 'parent' : 'student');
    const st = fatturaSettings || {};
    const childName = `${an.nome} ${an.cognome}`.trim();
    return {
        minor,
        recipient_type: type,
        recipient_nome: type === 'parent' ? an.parentNome : an.nome,
        recipient_cognome: type === 'parent' ? an.parentCognome : an.cognome,
        recipient_cf: type === 'parent' ? an.parentCf : an.cf,
        recipient_via: an.addr.via, recipient_civico: an.addr.civico, recipient_cap: an.addr.cap,
        recipient_comune: an.addr.comune, recipient_provincia: an.addr.provincia,
        descrizione: type === 'parent'
            ? String(st.descrizione_minori || 'corso di danza (per bambini - {allievo})').replace('{allievo}', childName)
            : String(st.descrizione_adulti || 'corso di danza')
    };
}

function openFatturaFromTransaction(txId) {
    if (!fatturaFeatureReady()) return;
    const existing = fatturaForTransaction(txId);
    if (existing) { openFatturaView(existing.id); return; }
    const tx = v2CreditTransactions.find((t) => t.id === txId);
    const s = tx && students.find((x) => x.id === tx.student_id);
    if (!tx || !s) return;
    const settingsProblems = fatturaSettingsProblems(fatturaSettings);
    if (settingsProblems.length) {
        alert('First complete the fattura Settings:\n- ' + settingsProblems.join('\n- '));
        openFatturaSettings();
        return;
    }
    const bundle = fatturaBundleFor(tx);
    const first = bundle[0];
    const s0 = students.find((x) => x.id === first.student_id) || s;
    const total = bundle.reduce((sum, x) => sum + Number(x.amount || 0), 0);
    const plan = planFatturaForPayment({ ...first, amount: total }, s0);
    if (plan.risk) { alert(plan.risk.msg); return; }
    const blocker = fatturaOrderBlocker(first.id);
    if (blocker && !confirm(blocker.msg + '\n\nMake this one anyway?')) return;
    const date = plan.d.data_fattura;
    const anno = Number(date.slice(0, 4));
    fatturaDraft = {
        mode: 'create', student_id: s0.id, transaction_id: first.id, source: 'app',
        anno, numero: nextFatturaNumber(anno), revision: 0, ...plan.d,
        extra_transaction_ids: bundle.slice(1).map((x) => x.id),
        paymentDate: String(first.created_at).slice(0, 10)
    };
    if (bundle.length > 1) {
        // siblings: «corso di danza (per bambini - Ravi Singh, Simran Singh)»
        const names = bundle.map((x) => {
            const an = getStudentAnagrafica(students.find((st) => st.id === x.student_id) || {});
            return `${an.nome || ''} ${an.cognome || ''}`.trim();
        }).filter(Boolean).join(', ');
        const st = fatturaSettings || {};
        fatturaDraft.descrizione = fatturaDraft.recipient_type === 'parent'
            ? String(st.descrizione_minori || 'corso di danza (per bambini - {allievo})').replace('{allievo}', names)
            : `${st.descrizione_adulti || 'corso di danza'} (${names})`;
    }
    openFatturaModalShell('New fattura', bundle.length > 1
        ? `Shared payment of ${dateIt(String(first.created_at).slice(0, 10))}: ${paymentShareText(bundle)} = €${moneyIt(total)}`
        : `${s.name} · payment €${tx.amount} of ${dateIt(String(tx.created_at).slice(0, 10))}`);
    renderFatturaForm();
}

// The draft of one fattura for one or more payments (oldest first) of one
// student: the total, dated from the latest payment; the others in extra_transaction_ids.
function fatturaDraftForPayments(s, rows) {
    const latest = rows[rows.length - 1];
    const total = rows.reduce((sum, x) => sum + Number(x.amount || 0), 0);
    const plan = planFatturaForPayment({ ...latest, amount: total }, s);
    const anno = Number(plan.d.data_fattura.slice(0, 4));
    const draft = {
        mode: 'create', student_id: s.id, transaction_id: latest.id, source: 'app',
        anno, numero: nextFatturaNumber(anno), revision: 0, ...plan.d,
        extra_transaction_ids: rows.slice(0, -1).map((x) => x.id),
        paymentDate: String(latest.created_at).slice(0, 10), joined: rows.length > 1 ? rows : null
    };
    return { plan, draft };
}

// ---- Many fatture at once: tick students ----
// One fattura per payment, never joined (the old backlog that was joined is
// done). Shared payments (siblings) and a payment to another CF are made by hand.
const fattureBulkSel = new Set();
function bulkPaymentsFor(g) {
    if (!g || !g.student) return [];
    const rows = g.txs.filter((t) => !t._bundle && !t.payment_group && !fatturaForTransaction(t.id))
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    if (!rows.length) return [];
    const cf = recipientCfForPayment(rows[rows.length - 1]);
    return rows.filter((t) => recipientCfForPayment(t) === cf);
}
function toggleFattureBulk(studentId, on) {
    if (on) fattureBulkSel.add(studentId); else fattureBulkSel.delete(studentId);
    updateFattureBulkBar();
}
function selectAllFattureBulk(on) {
    document.querySelectorAll('.fattureBulkBox:not(:disabled)').forEach((x) => {
        x.checked = on;
        if (on) fattureBulkSel.add(Number(x.dataset.sid)); else fattureBulkSel.delete(Number(x.dataset.sid));
    });
    updateFattureBulkBar();
}
function updateFattureBulkBar() {
    const btn = document.getElementById('fattureBulkBtn');
    if (btn) { btn.disabled = !fattureBulkSel.size; btn.textContent = `Make XML for selected (${fattureBulkSel.size})`; }
}
// Every selected student → { s, rows, draft, problems, warnings, on }, in
// date order, numbered as they will be saved (only the ticked ones count).
let fattureBulkItems = [];
function buildFattureBulkItems() {
    const groups = rechargesToInvoice();
    const items = [];
    groups.forEach((g) => {
        if (!g.student || !fattureBulkSel.has(g.student.id)) return;
        const all = bulkPaymentsFor(g);
        if (!all.length) return;
        const units = all.map((t) => [t]);
        const skipped = g.txs.length - all.length;
        units.forEach((rows) => {
            const { plan, draft } = fatturaDraftForPayments(g.student, rows);
            const { problems, warnings } = fatturaDataChecks(draft);
            if (plan.risk) problems.push(plan.risk.msg);
            if (skipped) warnings.push(`${skipped} other payment${skipped === 1 ? '' : 's'} (shared or to another person): make by hand.`);
            items.push({ s: g.student, rows, draft, problems, warnings, on: !problems.length && !warnings.length });
        });
    });
    items.sort((a, b) => a.draft.data_fattura.localeCompare(b.draft.data_fattura)
        || String(a.rows[a.rows.length - 1].created_at).localeCompare(String(b.rows[b.rows.length - 1].created_at)));
    // Same person, same day, together above €77.47 inside this batch too (not
    // only against fatture already saved): the later one waits for tomorrow.
    const dayTotal = new Map();
    items.forEach((x) => {
        if (x.problems.length) return;
        const cf = String(x.draft.recipient_cf || '').trim().toUpperCase();
        const key = `${cf}|${x.draft.data_fattura}`;
        const before = dayTotal.has(key) ? dayTotal.get(key) : fattureList
            .filter((f) => f.status !== 'rejected' && String(f.data_fattura).slice(0, 10) === x.draft.data_fattura && String(f.recipient_cf || '').trim().toUpperCase() === cf)
            .reduce((sum, f) => sum + Number(f.importo || 0), 0);
        const total = before + Number(x.draft.importo || 0);
        if (dayTotal.has(key) && total > BOLLO_SOGLIA) {
            x.problems.push(`Another fattura to the same person on ${dateIt(x.draft.data_fattura)} in this batch: together €${moneyIt(total)}, above €77,47 (bollo). Make this one tomorrow.`);
            x.on = false;
            return;
        }
        dayTotal.set(key, total);
    });
    return items;
}
function openFattureBulk() {
    if (!fatturaFeatureReady()) return;
    const settingsProblems = fatturaSettingsProblems(fatturaSettings);
    if (settingsProblems.length) {
        alert('First complete the fattura Settings:\n- ' + settingsProblems.join('\n- '));
        openFatturaSettings();
        return;
    }
    fattureBulkItems = buildFattureBulkItems();
    if (!fattureBulkItems.length) { alert('Nothing to make for the selected students.'); return; }
    renderFattureBulk();
}
function renderFattureBulk() {
    const items = fattureBulkItems;
    const on = items.filter((x) => x.on);
    // numbers in order over the ticked ones only
    const next = {};
    on.forEach((x) => {
        const anno = x.draft.anno;
        next[anno] = next[anno] || nextFatturaNumber(anno);
        x.draft.numero = next[anno]++;
    });
    const selIds = new Set(on.flatMap((x) => x.rows.map((t) => t.id)));
    const maxDate = on.reduce((m, x) => (x.draft.data_fattura > m ? x.draft.data_fattura : m), '');
    // not selected payments that would lose their own date
    const left = maxDate ? waitingFatturaPlans().filter((p) => !(p.t._bundle || [p.t]).some((t) => selIds.has(t.id)) && p.date < maxDate) : [];
    const cell = 'padding:6px 6px; border-top:1px solid var(--border-soft); vertical-align:top;';
    taxModal(`Make ${on.length} fattur${on.length === 1 ? 'a' : 'e'}`,
        `<p style="font-size:0.84em; margin-top:0;">One fattura per payment, numbered in date order. Untick any you want to check by hand.</p>
        ${left.length ? `<div style="font-size:0.82em; padding:8px 10px; margin-bottom:8px; background:var(--warning-soft); border-radius:var(--radius-sm);"><b>Not selected, would lose their payment date</b> (they'd get today's): ${escapeHtml(left.map((p) => `${p.student.name} ${dateIt(String(p.t.created_at).slice(0, 10))}`).join(', '))}. Tick them too, or make them first.</div>` : ''}
        <div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:0.8em;">
            <tr style="text-align:left; color:var(--ink-faint);"><th></th><th style="padding:4px 6px;">No.</th><th style="padding:4px 6px;">Date</th><th style="padding:4px 6px;">Issued to</th><th style="padding:4px 6px;">Payments</th><th style="padding:4px 6px; text-align:right;">€</th><th style="padding:4px 6px;"></th></tr>
            ${items.map((x, i) => `<tr style="${x.on ? '' : 'opacity:0.6;'}">
                <td style="${cell}"><input type="checkbox" ${x.on ? 'checked' : ''} ${x.problems.length ? 'disabled' : ''} onchange="fattureBulkItems[${i}].on = this.checked; renderFattureBulk()" style="width:17px; height:17px; margin:0;"></td>
                <td style="${cell} font-weight:700;">${x.on ? fmtNumeroFattura(x.draft) : '—'}</td>
                <td style="${cell} white-space:nowrap;">${dateIt(x.draft.data_fattura)}</td>
                <td style="${cell}">${escapeHtml(`${x.draft.recipient_cognome || ''}, ${x.draft.recipient_nome || ''}`)}${x.draft.recipient_type === 'parent' ? ` <span style="color:var(--ink-faint);">(parent of ${escapeHtml(x.s.name)})</span>` : ''}</td>
                <td style="${cell}">${escapeHtml(joinedPaymentsText(x.rows))}</td>
                <td style="${cell} text-align:right; white-space:nowrap; font-weight:700;">${moneyIt(x.draft.importo)}</td>
                <td style="${cell}">${x.problems.length ? `<span style="color:var(--danger); font-weight:600;">✗ ${escapeHtml(x.problems.join(' '))}</span>`
                    : x.warnings.length ? `<span style="color:var(--warning); font-weight:600;">⚠ ${escapeHtml(x.warnings.join(' '))}</span>`
                    : '<span style="color:var(--success); font-weight:700;">✓</span>'}${fatturaNeedsBollo(x.draft) ? ' <span class="badge badge-neutral">bollo €2</span>' : ''}</td>
            </tr>`).join('')}
        </table></div>`,
        `<div style="display:flex; gap:8px; margin-left:auto;"><button class="btn btn-outline" onclick="closeTaxModal2()">Cancel</button>
            <button class="btn btn-primary" id="fattureBulkSaveBtn" ${on.length ? '' : 'disabled'} onclick="saveFattureBulk()">Make ${on.length} XML</button></div>`);
}
async function saveFattureBulk() {
    const todo = fattureBulkItems.filter((x) => x.on);
    if (!todo.length) return;
    const btn = document.getElementById('fattureBulkSaveBtn');
    if (btn) btn.disabled = true;
    let made = 0, stop = '';
    for (const x of todo) {
        // fresh: date and number from the register as it is now
        if (x.rows.some((t) => fatturaForTransaction(t.id))) { stop = `${x.s.name}: a payment already has a fattura.`; break; }
        const { plan, draft } = fatturaDraftForPayments(x.s, x.rows);
        const last = lastFatturaDate(draft.anno);
        if (plan.risk || (last && draft.data_fattura < last)) { stop = `${x.s.name}: ${plan.risk ? plan.risk.msg : 'date out of order'}`; break; }
        const row = {
            anno: draft.anno, numero: draft.numero, data_fattura: draft.data_fattura,
            student_id: draft.student_id, transaction_id: draft.transaction_id, source: draft.source,
            recipient_type: draft.recipient_type, recipient_nome: draft.recipient_nome, recipient_cognome: draft.recipient_cognome, recipient_cf: draft.recipient_cf,
            recipient_via: draft.recipient_via, recipient_civico: draft.recipient_civico, recipient_cap: draft.recipient_cap,
            recipient_comune: draft.recipient_comune, recipient_provincia: draft.recipient_provincia,
            importo: draft.importo, descrizione: draft.descrizione, revision: 0,
            status: 'created', status_updated_at: new Date().toISOString()
        };
        if (draft.extra_transaction_ids.length) row.extra_transaction_ids = draft.extra_transaction_ids;
        row.xml = buildFatturaXml(fatturaSettings, row);
        row.file_name = fatturaFileName(fatturaSettings, row);
        const { data: inserted, error } = await supabaseClient.from('fatture').insert(row).select().single();
        if (error) { stop = `${x.s.name}: ${/duplicate|unique/i.test(error.message) ? 'number or payment already used — refresh the page' : error.message}`; break; }
        fattureList.unshift(inserted);
        fattureBulkSel.delete(x.s.id);
        made++;
    }
    closeTaxModal2();
    refreshFattureViews();
    if (stop) alert(`${made} of ${todo.length} made. Stopped at ${stop}`);
    if (made) downloadAllXmlZip();
}

function openManualFattura() {
    if (!fatturaFeatureReady()) return;
    const today = formatLocalDate(new Date());
    const anno = Number(today.slice(0, 4));
    fatturaDraft = {
        mode: 'manual', student_id: null, transaction_id: null, source: 'manual',
        data_fattura: today, anno, numero: nextFatturaNumber(anno), importo: '', revision: 0,
        recipient_type: 'student', recipient_nome: '', recipient_cognome: '', recipient_cf: '',
        recipient_via: '', recipient_civico: '', recipient_cap: '', recipient_comune: '', recipient_provincia: '',
        descrizione: (fatturaSettings && fatturaSettings.descrizione_adulti) || 'corso di danza'
    };
    openFatturaModalShell('Add a fattura already issued', 'For fatture made directly on the AdE website (e.g. up to 9/26). No XML is created.');
    renderFatturaForm();
}

// ---------- «Add fattura already issued»: fill it from AdE's XML ----------
// The XML of a fattura or nota di credito made on the AdE site: plain .xml,
// or the signed .xml.p7m (the XML sits inside it as text). Not the
// «ricevute» (…_RC_…, …_MC_…, …_NS_…): those carry no fattura data.
function parseAdeFatturaXml(text) {
    const m = String(text).match(/<(?:\w+:)?FatturaElettronica[\s>][\s\S]*?<\/(?:\w+:)?FatturaElettronica>/);
    if (!m) return null;
    const doc = new DOMParser().parseFromString(m[0], 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) return null;
    const first = (parent, n) => { const el = parent && parent.getElementsByTagName(n)[0]; return el ? el.textContent.trim() : ''; };
    const gen = doc.getElementsByTagName('DatiGeneraliDocumento')[0];
    const cess = doc.getElementsByTagName('CessionarioCommittente')[0];
    if (!gen || !cess) return null;
    const sede = cess.getElementsByTagName('Sede')[0];
    const coll = doc.getElementsByTagName('DatiFattureCollegate')[0];
    const data = first(gen, 'Data');
    const lines = [...doc.getElementsByTagName('PrezzoTotale')].reduce((s, el) => s + Number(el.textContent || 0), 0);
    const denominazione = first(cess, 'Denominazione');
    return {
        tipo_documento: first(gen, 'TipoDocumento') === 'TD04' ? 'TD04' : 'TD01',
        numero: Number((first(gen, 'Numero').match(/\d+/) || [])[0]) || null,
        numeroTxt: first(gen, 'Numero'),
        data_fattura: data, anno: Number(data.slice(0, 4)) || null,
        recipient_cf: (first(cess, 'CodiceFiscale') || first(cess, 'IdCodice')).toUpperCase(),
        recipient_nome: denominazione ? '' : first(cess, 'Nome'),
        recipient_cognome: denominazione || first(cess, 'Cognome'),
        recipient_via: first(sede, 'Indirizzo'), recipient_civico: first(sede, 'NumeroCivico'),
        recipient_cap: first(sede, 'CAP'), recipient_comune: first(sede, 'Comune'), recipient_provincia: first(sede, 'Provincia'),
        descrizione: first(doc.getElementsByTagName('DettaglioLinee')[0], 'Descrizione'),
        importo: Number(first(gen, 'ImportoTotaleDocumento')) || Math.round(lines * 100) / 100,
        collegata: coll ? { numero: Number((first(coll, 'IdDocumento').match(/\d+/) || [])[0]) || null, data: first(coll, 'Data') } : null
    };
}
// The XML text out of the file. A signed .p7m keeps it inside, sometimes in
// pieces with a few binary bytes between them (0x04 + length), sometimes the
// whole .p7m is saved as base64 text.
function adeXmlText(buf) {
    let raw = Array.from(new Uint8Array(buf), (b) => String.fromCharCode(b)).join('');
    if (!/FatturaElettronica/.test(raw)) {
        const b64 = raw.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
        if (/^[A-Za-z0-9+/=]{100,}$/.test(b64)) { try { raw = atob(b64); } catch (e) { /* not base64 */ } }
    }
    const start = raw.search(/<(?:\w+:)?FatturaElettronica[\s>]/);
    const end = raw.match(/<\/(?:\w+:)?FatturaElettronica>/);
    if (start < 0 || !end) return raw;
    const xml = raw.slice(start, raw.lastIndexOf(end[0]) + end[0].length)
        .replace(/\x04(?:\x82[\s\S]{2}|\x81[\s\S]|[\x00-\x7f])/g, '');
    return new TextDecoder('utf-8').decode(Uint8Array.from(xml, (c) => c.charCodeAt(0)));
}
async function fillFatturaFromXml(input) {
    const file = input.files && input.files[0];
    if (!file) return;
    const text = adeXmlText(await file.arrayBuffer());
    const x = parseAdeFatturaXml(text);
    if (!x || !x.numero || !x.data_fattura) {
        const kind = /Ricevuta|Notifica/.test(text) ? 'a «ricevuta» from AdE (it has no fattura data)'
            : /FileMetadati/.test(text) ? 'the «metadati» file (…_MT_…), not the fattura'
            : /FatturaElettronica/.test(text) ? 'a fattura the app could not read (send it to the developer)'
            : 'not a fattura XML';
        alert(`«${file.name}» is ${kind}.\n\nChoose the fattura's own file: «Fatture e Corrispettivi» → «Consultazione» → «Fatture emesse» → open the fattura → download the file (IT…_xxxxx.xml or .xml.p7m, without _MC_ / _RC_ / _MT_).`);
        input.value = '';
        return;
    }
    const A = window.Anagrafica;
    const d = fatturaDraft;
    readFatturaForm();
    Object.assign(d, {
        tipo_documento: x.tipo_documento, numero: x.numero, anno: x.anno, data_fattura: x.data_fattura, importo: x.importo,
        descrizione: x.descrizione || d.descrizione,
        recipient_cf: x.recipient_cf, recipient_nome: A.titleCase(x.recipient_nome), recipient_cognome: A.titleCase(x.recipient_cognome),
        recipient_via: x.recipient_via, recipient_civico: x.recipient_civico, recipient_cap: x.recipient_cap,
        recipient_comune: x.recipient_comune, recipient_provincia: x.recipient_provincia,
        transaction_id: null, xmlImported: file.name
    });
    // A nota di credito: linked to the fattura it cancels, when it's in the register
    d.collegata_id = null;
    if (x.tipo_documento === 'TD04' && x.collegata && x.collegata.numero) {
        const y = Number(String(x.collegata.data).slice(0, 4)) || x.anno;
        const o = fattureList.find((f) => !fatturaIsNc(f) && f.anno === y && f.numero === x.collegata.numero);
        d.collegata_id = o ? o.id : null;
    }
    // The student, from the codice fiscale (own or parent's)
    if (!d.student_id && typeof suggestStudentForFattura === 'function') {
        const s = suggestStudentForFattura({ recipient_cf: x.recipient_cf });
        if (s) {
            d.student_id = s.id;
            d.recipient_type = String(s.codiceFiscale || '').toUpperCase() === x.recipient_cf ? 'student' : 'parent';
        }
    }
    renderFatturaForm();
}

// Edit a fattura added by hand / imported (source 'manual'): it's only a
// register entry (nothing was sent to AdE from here), so every field —
// date, importo, number, intestatario — can be fixed at any time.
function startManualFatturaEdit(id) {
    const f = fattureList.find((x) => x.id === id);
    if (!f || f.source !== 'manual') return;
    fatturaDraft = { ...f, mode: 'editManual' };
    openFatturaModalShell(`Edit fattura ${fmtNumeroFattura(f)}`, 'Added by hand: fix the data as in the PDF. Nothing changes on AdE.');
    renderFatturaForm();
}

function startFatturaCorrection(id) {
    const f = fattureList.find((x) => x.id === id);
    if (!f) return;
    fatturaDraft = { ...f, mode: 'correct' };
    openFatturaModalShell(`Correct fattura ${fmtNumeroFattura(f)}`, 'Same number and same date: AdE accepts the resend of a rejected fattura within 5 days.');
    renderFatturaForm();
}

function renderFatturaForm() {
    const d = fatturaDraft;
    const body = document.getElementById('fatturaModalBody');
    const footer = document.getElementById('fatturaModalFooter');
    const v = (x) => escapeHtml(x == null ? '' : String(x));
    const locked = d.mode === 'correct';
    const manualLike = d.mode === 'manual' || d.mode === 'editManual';
    const s = d.student_id ? students.find((x) => x.id === d.student_id) : null;
    const studentOptions = manualLike
        ? `<div class="field"><label>Student (to show them the PDF)</label>
            <select id="fmStudent" onchange="onFatturaStudentChange()">
                <option value="">— none —</option>
                ${students.slice().sort((a, b) => a.name.localeCompare(b.name)).map((x) => `<option value="${x.id}" ${x.id === d.student_id ? 'selected' : ''}>${escapeHtml(studentLabel(x))}</option>`).join('')}
            </select></div>
           ${s ? `<div class="field"><label>Payment it belongs to</label>
            <select id="fmTx">
                <option value="">— none —</option>
                ${paymentsForManualFattura(s.id, d.transaction_id).map((t) => `<option value="${t.id}" ${t.id === d.transaction_id ? 'selected' : ''}>${dateIt(String(t.created_at).slice(0, 10))} · €${moneyIt(t.amount)}</option>`).join('')}
            </select></div>` : ''}`
        : '';
    const minorNote = d.minor ? `<div style="font-size:0.8em; color:var(--warning); font-weight:600; margin:-4px 0 10px;">Student under 18: the fattura goes to the parent.</div>` : '';
    const docType = manualLike && fatturaNcReady() ? `<div class="field"><label>Document type</label>
            <select id="fmDocType">
                <option value="TD01" ${d.tipo_documento !== 'TD04' ? 'selected' : ''}>Fattura (TD01)</option>
                <option value="TD04" ${d.tipo_documento === 'TD04' ? 'selected' : ''}>Nota di credito (TD04)</option>
            </select></div>` : '';
    const fromXml = d.mode === 'manual' && !d.legacy ? `<div class="field"><label>Fill from AdE XML (optional)</label>
            <input type="file" accept=".xml,.p7m,application/xml,text/xml" onchange="fillFatturaFromXml(this)">
            <div style="font-size:0.78em; margin-top:4px; ${d.xmlImported ? 'color:var(--success); font-weight:600;' : 'color:var(--ink-faint);'}">${d.xmlImported
                ? `✓ Filled from ${escapeHtml(d.xmlImported)}${d.tipo_documento === 'TD04' ? ' (nota di credito)' : ''}: check and save.`
                : 'The XML of a fattura made on the AdE site: everything below is filled in for you.'}</div></div>` : '';
    body.innerHTML = `
        ${fromXml}
        ${docType}
        ${studentOptions}
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:1;"><label>Number</label>
                <div style="display:flex; align-items:center; gap:4px;">
                    <input id="fmNumero" type="number" min="1" value="${v(d.numero)}" ${manualLike ? '' : 'readonly'} style="max-width:90px;">
                    <span style="font-weight:700;">/ <span id="fmAnnoLabel">${String(d.anno).slice(-2)}</span></span>
                </div>
            </div>
            <div class="field" style="flex:1;"><label>Date</label><input id="fmData" type="date" value="${v(d.data_fattura)}" ${locked || d.mode === 'create' ? 'readonly' : ''} onblur="onFatturaDateChange()" onkeydown="if (event.key === 'Enter') this.blur();"></div>
        </div>
        ${d.mode === 'create' && d.paymentDate ? `<div style="font-size:0.78em; color:var(--ink-faint); margin:-6px 0 10px;">Payment of${dateIt(d.paymentDate)}. ${d.paymentDate === d.data_fattura ? 'Fattura date = payment date.'
            : daysBetween(d.paymentDate, formatLocalDate(new Date())) > FATTURA_PAYMENT_DATE_DAYS ? `Paid more than ${FATTURA_PAYMENT_DATE_DAYS} days ago: the fattura gets today's date.`
            : `A fattura of ${dateIt(lastFatturaDate(Number(d.paymentDate.slice(0, 4))) || d.data_fattura)} already exists, so this one gets today's date (dates must stay in order).`}${d.paymentDate.slice(0, 4) !== String(d.data_fattura).slice(0, 4) ? ` <b style="color:var(--warning);">Payment of ${d.paymentDate.slice(0, 4)}, fattura dated ${String(d.data_fattura).slice(0, 4)}.</b>` : ''}</div>` : ''}
        ${s ? `<div class="field"><label>Issued to</label>
            <select id="fmTipo" onchange="onFatturaTipoChange()" ${locked ? 'disabled' : ''}>
                <option value="student" ${d.recipient_type === 'student' ? 'selected' : ''}>Student</option>
                <option value="parent" ${d.recipient_type === 'parent' ? 'selected' : ''}>Parent</option>
            </select></div>` : ''}
        ${minorNote}
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:1;"><label>First name («Nome»)</label><input id="fmNome" value="${v(d.recipient_nome)}" oninput="updateFatturaFormChecks()"></div>
            <div class="field" style="flex:1;"><label>Last name («Cognome»)</label><input id="fmCognome" value="${v(d.recipient_cognome)}" oninput="updateFatturaFormChecks()"></div>
        </div>
        <div class="field"><label>Codice fiscale</label><input id="fmCf" maxlength="16" style="text-transform:uppercase;" value="${v(d.recipient_cf)}" oninput="updateFatturaFormChecks()"><div id="fmCfStatus" class="cf-status"></div></div>
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:3;"><label>Street («Via / Piazza»)</label><input id="fmVia" value="${v(d.recipient_via)}" oninput="updateFatturaFormChecks()"></div>
            <div class="field" style="flex:1;"><label>House no.</label><input id="fmCivico" value="${v(d.recipient_civico)}"></div>
        </div>
        <div class="field"><label>Town («Comune»)</label><input id="fmComune" placeholder="Type and pick from the list…"></div>
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:1;"><label>Provincia</label><input id="fmProvincia" maxlength="2"></div>
            <div class="field" style="flex:1;"><label>CAP (postcode)</label><input id="fmCap"></div>
        </div>
        <div id="fmAddrStatus" style="font-size:0.78em; font-weight:600; margin:-6px 0 10px;"></div>
        <div class="field"><label>Description (printed on the fattura, in Italian)</label><input id="fmDescrizione" maxlength="200" value="${v(d.descrizione)}"></div>
        <div class="field"><label>Amount (€)</label><input id="fmImporto" type="number" step="0.01" min="0" value="${v(d.importo)}" oninput="updateBolloNote()">
            <div id="fmBolloNote" style="font-size:0.78em; color:var(--ink-faint); margin-top:4px;"></div></div>
        ${d.mode === 'manual' && d.legacy
            ? `<div class="field"><label>Fattura PDF</label>${d.legacy.pdfPath
                ? `<div style="display:flex; align-items:center; gap:8px; font-size:0.86em;"><span style="color:var(--success); font-weight:700;">✓ Already uploaded</span><button type="button" class="btn btn-outline btn-sm" onclick="viewTaxPdf('${escapeHtml(d.legacy.pdfPath).replace(/'/g, "\\'")}')">Open the PDF to check</button></div>`
                : '<div style="font-size:0.84em; color:var(--ink-faint);">No PDF in the old archive: it will be made from the data.</div>'}
                <div style="font-size:0.78em; color:var(--warning); margin-top:6px;">Check number, date, recipient, and type the amount as in the PDF.</div></div>`
            : d.mode === 'manual' ? `<div class="field"><label>Fattura PDF (optional, from AdE)</label><input id="fmPdf" type="file" accept="application/pdf,.pdf"></div>`
            : d.mode === 'editManual' ? `<div style="font-size:0.8em; color:var(--ink-faint); margin-bottom:8px;">${d.manual_pdf_path ? 'The uploaded PDF stays the same.' : 'The PDF is made again with the corrected data.'}</div>` : ''}
        ${s && !manualLike ? `<div style="font-size:0.78em; color:var(--ink-faint);">The data comes from the student's record. If something is wrong, fix it in the record too.</div>` : ''}`;
    const A = window.Anagrafica;
    const comuneEl = document.getElementById('fmComune'), provEl = document.getElementById('fmProvincia'), capEl = document.getElementById('fmCap');
    A.attachComunePicker(comuneEl, provEl, capEl, updateFatturaFormChecks);
    A.setComuneValue(comuneEl, provEl, capEl, d.recipient_comune, d.recipient_provincia, d.recipient_cap);
    A.loadComuni().then(updateFatturaFormChecks).catch(() => {});
    updateFatturaFormChecks();
    const saveLabel = d.mode === 'create' ? 'Create and download XML' : d.mode === 'correct' ? 'Save and download corrected XML' : d.mode === 'editManual' ? 'Save changes' : 'Save to the register';
    footer.innerHTML = `
        <button class="btn btn-outline" onclick="${d.mode === 'correct' || d.mode === 'editManual' ? `openFatturaView(${d.id})` : 'closeFatturaModal()'}">Cancel</button>
        <button class="btn btn-primary" id="fmSaveBtn" onclick="saveFatturaForm()">${saveLabel}</button>`;
}

function readFatturaForm() {
    const d = fatturaDraft;
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const A = window.Anagrafica;
    d.data_fattura = val('fmData');
    d.anno = Number(d.data_fattura.slice(0, 4)) || d.anno;
    d.numero = Number(val('fmNumero'));
    d.recipient_nome = A.titleCase(val('fmNome'));
    d.recipient_cognome = A.titleCase(val('fmCognome'));
    d.recipient_cf = A.normalizeCf(val('fmCf'));
    d.recipient_via = val('fmVia');
    d.recipient_civico = val('fmCivico');
    d.recipient_comune = val('fmComune');
    d.recipient_provincia = val('fmProvincia').toUpperCase();
    d.recipient_cap = val('fmCap');
    d.descrizione = val('fmDescrizione');
    d.importo = Number(val('fmImporto'));
    const txEl = document.getElementById('fmTx');
    if (txEl) d.transaction_id = Number(txEl.value) || null;
    const typeEl = document.getElementById('fmDocType');
    if (typeEl) d.tipo_documento = typeEl.value;
    if (d.tipo_documento === 'TD04') d.transaction_id = null; // a nota di credito is not a payment's fattura
    return d;
}
function updateBolloNote() {
    const el = document.getElementById('fmBolloNote');
    if (!el) return;
    const v = Number(document.getElementById('fmImporto')?.value || 0);
    el.textContent = v > BOLLO_SOGLIA ? '+ €2 bollo (above €77,47: declared in the XML, paid by the studio each quarter)' : '';
}
function updateFatturaFormChecks() {
    updateBolloNote();
    const A = window.Anagrafica;
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const cfEl = document.getElementById('fmCfStatus');
    if (!cfEl) return;
    const cf = A.normalizeCf(val('fmCf'));
    if (!cf) { cfEl.className = 'cf-status bad'; cfEl.textContent = 'Required'; }
    else {
        const v = A.validateCodiceFiscale(cf);
        if (!v.valid) { cfEl.className = 'cf-status bad'; cfEl.textContent = '✗ Not valid: ' + v.reason; }
        else if (A.cfMatchesName(cf, val('fmNome'), val('fmCognome')) === false) {
            cfEl.className = 'cf-status warn';
            cfEl.textContent = A.cfMatchesName(cf, val('fmCognome'), val('fmNome')) ? '⚠ First and last name are swapped' : "⚠ Doesn't match first and last name";
        } else { cfEl.className = 'cf-status ok'; cfEl.textContent = '✓ Valid'; }
    }
    const st = document.getElementById('fmAddrStatus');
    const av = A.validateAddress({ via: val('fmVia'), civico: val('fmCivico'), cap: val('fmCap'), comune: val('fmComune'), provincia: val('fmProvincia') });
    const all = av.problems.concat(av.warnings);
    st.style.color = all.length ? 'var(--warning)' : 'var(--success)';
    st.textContent = all.length ? '⚠ Address: ' + all.join(', ') : '✓ Address complete';
}
function onFatturaDateChange() {
    const d = fatturaDraft;
    if (!d) return;
    const date = document.getElementById('fmData').value;
    const anno = Number(String(date).slice(0, 4));
    // Only once a full, real year is typed (not while typing "2", "20"…).
    if (!anno || anno < 2000 || anno === d.anno) return;
    readFatturaForm();
    d.anno = anno;
    if (d.mode !== 'correct' && d.mode !== 'editManual') d.numero = nextFatturaNumber(anno);
    renderFatturaForm();
}
function onFatturaTipoChange() {
    const d = fatturaDraft;
    readFatturaForm();
    const s = students.find((x) => x.id === d.student_id);
    if (!s) return;
    Object.assign(d, fatturaRecipientFor(s, d.data_fattura, document.getElementById('fmTipo').value));
    renderFatturaForm();
}
// A student's recharges that have no fattura yet (plus the one already linked
// to this fattura), newest first — for the «Payment it belongs to» select.
function paymentsForManualFattura(studentId, currentTxId) {
    return (typeof v2CreditTransactions === 'undefined' ? [] : v2CreditTransactions)
        .filter((t) => t.student_id === studentId && t.type === 'recharge' && !t.deleted_at && t.id
            && (t.id === currentTxId || !fatturaForTransaction(t.id)))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}
function onFatturaStudentChange() {
    const d = fatturaDraft;
    readFatturaForm();
    const id = Number(document.getElementById('fmStudent').value) || null;
    d.student_id = id;
    d.transaction_id = null; // another student: choose their payment again
    const s = id && students.find((x) => x.id === id);
    if (s) Object.assign(d, fatturaRecipientFor(s, d.data_fattura));
    renderFatturaForm();
}

// An address fixed in the fattura form also goes into the student's record, so
// the next fattura starts right. Fatture already made keep their own copy of the
// address (their PDF/XML never change); only future ones use the record.
async function writeBackFatturaAddress(s, d) {
    if (!s) return;
    const an = getStudentAnagrafica(s);
    const next = {
        via: d.recipient_via || '', civico: d.recipient_civico || '', cap: d.recipient_cap || '',
        comune: d.recipient_comune || '', provincia: d.recipient_provincia || ''
    };
    if (!Object.values(next).some(Boolean)) return;
    const same = !an.addrSuggested && Object.keys(next).every((k) => String(an.addr[k] || '') === next[k]);
    if (same) return;
    const back = {
        addr_via: next.via, addr_civico: next.civico, addr_cap: next.cap, addr_comune: next.comune, addr_provincia: next.provincia,
        address: [next.via, next.civico, next.cap, next.comune, next.provincia].join('|')
    };
    const { error } = await writeStudentWithSchemaFallback(back, s.id);
    if (!error) Object.assign(s, { addrVia: next.via, addrCivico: next.civico, addrCap: next.cap, addrComune: next.comune, addrProvincia: next.provincia, address: back.address });
}

let fatturaSaveInProgress = false;
async function saveFatturaForm() {
    if (fatturaSaveInProgress) return;
    const d = readFatturaForm();
    const manual = d.mode === 'manual' || d.mode === 'editManual';
    const { problems, warnings } = fatturaDataChecks(d, { manual });
    if (d.mode !== 'correct') {
        if (fattureList.some((f) => f.id !== d.id && f.anno === d.anno && f.numero === d.numero && fatturaTipo(f) === fatturaTipo(d))) problems.push(`Number ${d.numero}/${String(d.anno).slice(-2)} is already used.`);
        const last = lastFatturaDate(d.anno);
        if (!manual && last && d.data_fattura < last) problems.push(`The date can't be before the year's last fattura (${dateIt(last)}): numbers and dates must go in order.`);
    }
    if (d.mode === 'create') {
        const risk = bolloSplitRisk(d);
        if (risk) problems.push(risk.msg);
    }
    if (problems.length) { alert('Fix first:\n\n- ' + problems.join('\n- ')); return; }
    if (warnings.length && !confirm('Careful:\n\n- ' + warnings.join('\n- ') + '\n\nContinue anyway?')) return;

    const row = {
        anno: d.anno, numero: d.numero, data_fattura: d.data_fattura,
        student_id: d.student_id, transaction_id: d.transaction_id, source: d.source,
        recipient_type: d.recipient_type, recipient_nome: d.recipient_nome, recipient_cognome: d.recipient_cognome, recipient_cf: d.recipient_cf,
        recipient_via: d.recipient_via, recipient_civico: d.recipient_civico, recipient_cap: d.recipient_cap,
        recipient_comune: d.recipient_comune, recipient_provincia: d.recipient_provincia,
        importo: d.importo, descrizione: d.descrizione
    };
    if (d.mode === 'create' && d.extra_transaction_ids && d.extra_transaction_ids.length) row.extra_transaction_ids = d.extra_transaction_ids;
    if (d.mode === 'create' && d.old_payment_keys && d.old_payment_keys.length) row.old_payment_keys = d.old_payment_keys;
    if (manual && d.tipo_documento) row.tipo_documento = d.tipo_documento;
    if (d.mode === 'manual' && d.collegata_id) row.collegata_id = d.collegata_id;
    fatturaSaveInProgress = true;
    const btn = document.getElementById('fmSaveBtn');
    if (btn) btn.disabled = true;
    try {
        if (d.mode === 'editManual') {
            const f = fattureList.find((x) => x.id === d.id);
            const update = { ...row, source: 'manual' };
            // now a nota di credito: the student must not see it as a fattura
            if (update.tipo_documento === 'TD04' && f.pdf_token) {
                try { await unpublishFatturaPdf(f); } catch (e) { console.error('Could not remove published PDF:', e); }
                update.pdf_token = null;
            }
            const { error } = await supabaseClient.from('fatture').update(update).eq('id', d.id);
            if (error) throw error;
            Object.assign(f, update);
            // A PDF made from the data (no uploaded one, not an imported
            // file) is out of date now — republish it if the student sees it.
            if (f.pdf_token && !f.manual_pdf_path && !f.legacy_payment_id && f.student_id) {
                try {
                    await unpublishFatturaPdf(f);
                    const token = await publishFatturaPdf(f);
                    await supabaseClient.from('fatture').update({ pdf_token: token }).eq('id', f.id);
                    f.pdf_token = token;
                } catch (e) { console.error('Could not refresh published PDF:', e); }
            }
            refreshFattureViews();
            openFatturaView(f.id);
            return;
        }

        if (d.mode === 'manual') {
            row.status = 'accepted';
            row.status_updated_at = new Date().toISOString();
            if (d.legacy) {
                row.legacy_payment_id = d.legacy.paymentId;
                if (d.legacy.pdfPath) row.manual_pdf_path = d.legacy.pdfPath;
            }
            const file = d.legacy ? null : document.getElementById('fmPdf')?.files?.[0];
            if (file) {
                const path = `fatture/${d.anno}-${d.numero}-${Date.now()}.pdf`;
                const { error: upErr } = await supabaseClient.storage.from(TAX_BUCKET).upload(path, file, { contentType: 'application/pdf', upsert: false });
                if (upErr) throw upErr;
                row.manual_pdf_path = path;
            }
            const { data: inserted, error } = await supabaseClient.from('fatture').insert(row).select().single();
            if (error) throw error;
            fattureList.unshift(inserted);
            // An imported entry already has a published copy (the old Tax
            // Records publicToken) — reuse it instead of publishing twice.
            if (d.legacy && d.legacy.publicToken && inserted.student_id) {
                const token = `${d.legacy.publicToken}.pdf`;
                await supabaseClient.from('fatture').update({ pdf_token: token }).eq('id', inserted.id);
                inserted.pdf_token = token;
            } else if (inserted.student_id && !fatturaIsNc(inserted)) {
                try {
                    const token = await publishFatturaPdf(inserted);
                    if (token) {
                        await supabaseClient.from('fatture').update({ pdf_token: token }).eq('id', inserted.id);
                        inserted.pdf_token = token;
                    }
                } catch (e) { console.error('Could not publish manual fattura PDF:', e); }
            }
            refreshFattureViews();
            openFatturaView(inserted.id);
            return;
        }

        if (d.mode === 'correct') {
            const revision = (d.revision || 0) + 1;
            const draft = { ...row, revision };
            const update = {
                ...row, revision, status: 'created', status_updated_at: new Date().toISOString(),
                xml: buildFatturaXml(fatturaSettings, draft), file_name: fatturaFileName(fatturaSettings, draft)
            };
            const { error } = await supabaseClient.from('fatture').update(update).eq('id', d.id);
            if (error) throw error;
            const f = fattureList.find((x) => x.id === d.id);
            Object.assign(f, update);
            await writeBackFatturaAddress(students.find((x) => x.id === d.student_id), d);
            downloadFatturaXml(f.id);
            refreshFattureViews();
            openFatturaView(f.id);
            return;
        }

        // create
        const draft = { ...row, revision: 0 };
        row.revision = 0;
        row.status = 'created';
        row.status_updated_at = new Date().toISOString();
        row.xml = buildFatturaXml(fatturaSettings, draft);
        row.file_name = fatturaFileName(fatturaSettings, draft);
        const { data: inserted, error } = await supabaseClient.from('fatture').insert(row).select().single();
        if (error) throw error;
        fattureList.unshift(inserted);
        // Fill missing parent details back into the student's record, so the
        // next fattura (and Controllo dati) already has them.
        const s = students.find((x) => x.id === d.student_id);
        if (s && d.recipient_type === 'parent' && (!s.parentNome || !s.parentCognome || !s.parentCodiceFiscale)) {
            const back = {
                parent_nome: s.parentNome || d.recipient_nome,
                parent_cognome: s.parentCognome || d.recipient_cognome,
                parent_codice_fiscale: s.parentCodiceFiscale || d.recipient_cf
            };
            back.parentName = `${back.parent_nome} ${back.parent_cognome}`.trim();
            const { error: backErr } = await writeStudentWithSchemaFallback(back, s.id);
            if (!backErr) { s.parentNome = back.parent_nome; s.parentCognome = back.parent_cognome; s.parentCodiceFiscale = back.parent_codice_fiscale; s.parentName = back.parentName; }
        }
        await writeBackFatturaAddress(s, d);
        downloadFatturaXml(inserted.id);
        refreshFattureViews();
        openFatturaView(inserted.id);
    } catch (e) {
        const msg = String(e?.message || e);
        alert(/duplicate|unique/i.test(msg)
            ? 'This number (or this payment) already has a fattura. Refresh the page and try again.'
            : 'Could not save the fattura: ' + msg);
    } finally {
        fatturaSaveInProgress = false;
        if (btn) btn.disabled = false;
    }
}

function openFatturaView(id) {
    const f = fattureList.find((x) => x.id === id);
    if (!f) return;
    fatturaDraft = null;
    const s = f.student_id ? students.find((x) => x.id === f.student_id) : null;
    const ncOrig = fatturaIsNc(f) ? fattureList.find((x) => x.id === f.collegata_id) : null;
    const ncBy = fatturaCancelledBy(f);
    openFatturaModalShell(`${fatturaIsNc(f) ? 'Nota di credito' : 'Fattura'} ${fmtNumeroFattura(f)}`, `${dateIt(f.data_fattura)} · ${fatturaIsNc(f) ? '−' : ''}€${moneyIt(f.importo)}${f.source === 'manual' ? ' · added by hand' : ''}`);
    const row = (label, value) => `<div class="details-row" style="display:flex; justify-content:space-between; gap:10px; padding:6px 0; border-bottom:1px solid var(--border-soft); font-size:0.87em;"><span style="color:var(--ink-faint);">${label}</span><span style="font-weight:600; text-align:right;">${escapeHtml(value || '—')}</span></div>`;
    const statusButtons = Object.keys(FATTURA_STATUS).map((k) => `
        <button class="btn btn-sm ${f.status === k ? 'btn-primary' : 'btn-outline'}" title="${escapeHtml(FATTURA_STATUS[k].hint)}" onclick="setFatturaStatus(${f.id}, '${k}')">${FATTURA_STATUS[k].label}</button>`).join('');
    const isLatest = nextFatturaNumber(f.anno, fatturaTipo(f)) === f.numero + 1;
    document.getElementById('fatturaModalBody').innerHTML = `
        ${row('Issued to', `${f.recipient_cognome}, ${f.recipient_nome}${f.recipient_type === 'parent' ? ' (parent)' : ''}`)}
        ${ncOrig ? row('Cancels', `fattura ${fmtNumeroFattura(ncOrig)} of ${dateIt(ncOrig.data_fattura)}`) : ''}
        ${ncBy ? row('Cancelled by', `nota di credito ${fmtNumeroFattura(ncBy)} of ${dateIt(ncBy.data_fattura)}`) : ''}
        ${row('Codice fiscale', f.recipient_cf)}
        ${row('Address', [f.recipient_via, f.recipient_civico].filter(Boolean).join(' ') + (f.recipient_comune ? ` - ${f.recipient_cap || ''} ${f.recipient_comune} (${f.recipient_provincia || ''})` : ''))}
        ${row('Description', f.descrizione)}
        ${row(fatturaExtraIds(f).length ? 'Students' : 'Student', [f.student_id, ...fatturaExtraIds(f).map((id) => (v2CreditTransactions.find((t) => t.id === id) || {}).student_id)]
            .map((sid) => (students.find((x) => x.id === sid) || {}).name).filter(Boolean).join(', ') || '—')}
        ${(() => {
            const t = f.transaction_id && v2CreditTransactions.find((x) => x.id === f.transaction_id);
            if (!t || !t.payment_group) return '';
            const all = paymentGroupRows(t);
            const others = [...new Set(all.map((x) => fatturaForTransaction(x.id)).filter((o) => o && o.id !== f.id))];
            return row('Paid with', `one ${t.payment_method === 'cash' ? 'cash' : 'bonifico'} payment of €${moneyIt(paymentGroupTotal(t))} (${paymentShareText(all)})`
                + (others.length ? ` · together with ${others.map((o) => fmtNumeroFattura(o)).join(', ')}` : ''));
        })()}
        ${f.file_name ? row('XML file', f.file_name) : ''}
        <div class="section-label">Status</div>
        ${f.status === 'created' || f.status === 'uploaded' ? `
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; padding:10px 12px; margin-bottom:10px; background:var(--success-soft); border:1px solid #bbf7d0; border-radius:var(--radius-sm);">
            <span style="flex:1; min-width:180px; font-size:0.85em;">Uploaded the XML to AdE? One tap and the fattura is <b>Accepted</b> (the student sees the PDF).</span>
            <button class="btn btn-success" onclick="setFatturaStatus(${f.id}, 'accepted', true)">${iconLabel('check-circle', 'Uploaded to AdE', 15)}</button>
        </div>` : ''}
        <div style="display:flex; flex-wrap:wrap; gap:6px;">${statusButtons}</div>
        <div style="font-size:0.78em; color:var(--ink-soft); margin-top:8px; line-height:1.5;">
            ${escapeHtml(FATTURA_STATUS[f.status]?.hint || '')}<br>
            Check the outcome on AdE: «Fatture e Corrispettivi» → «Monitoraggio» → «Fatture emesse».
            ${fatturaHiddenFromStudent(f) ? `<br><strong>Not shown to the student</strong> (${fatturaIsNc(f) ? 'nota di credito' : f.annullata_da ? 'cancelled' : 'made now for an old payment'}): it stays in your register only.`
                : f.status === 'accepted' ? (f.pdf_token ? '<br><strong style="color:var(--success);">The student sees the PDF in their portal.</strong>' : (f.student_id ? '' : '<br>No student linked: the PDF is not in a portal.')) : '<br>The student sees the PDF only once it is Accepted.'}
        </div>`;
    document.getElementById('fatturaModalFooter').innerHTML = `
        ${f.status === 'created' || f.source === 'manual' ? `<button class="btn btn-danger" onclick="deleteFattura(${f.id})" title="Delete from the register">${icon('trash', 15)}</button>` : ''}
        ${fatturaCanCancel(f) ? `<button class="btn btn-danger" title="Wrong name or amount: cancel it with a nota di credito, then make a new fattura" onclick="createNotaDiCredito(${f.id})">Cancel with nota di credito</button>` : ''}
        <div style="display:flex; gap:8px; margin-left:auto; flex-wrap:wrap;">
            ${f.status === 'rejected' ? `<button class="btn btn-outline" onclick="startFatturaCorrection(${f.id})">Correct</button>` : ''}
            ${f.annullata_da && f.orig_transaction_id && !fatturaForTransaction(f.orig_transaction_id) ? `<button class="btn btn-outline" onclick="closeFatturaModal(); openFatturaFromTransaction(${f.orig_transaction_id});">Make the new fattura</button>` : ''}
            ${f.source === 'manual' ? `<button class="btn btn-outline" onclick="startManualFatturaEdit(${f.id})">${iconLabel('edit', 'Edit', 14)}</button>` : ''}
            ${f.xml ? `<button class="btn btn-outline" onclick="downloadFatturaXml(${f.id})">${iconLabel('download', 'XML', 14)}</button>` : ''}
            <button class="btn btn-primary" onclick="openFatturaPdf(${f.id})">${iconLabel('file-text', 'PDF', 14)}</button>
        </div>`;
}

async function deleteFattura(id) {
    const f = fattureList.find((x) => x.id === id);
    if (!f || (f.status !== 'created' && f.source !== 'manual')) return;
    const isLatest = nextFatturaNumber(f.anno, fatturaTipo(f)) === f.numero + 1;
    const msg = fatturaIsNc(f)
        ? `Delete nota di credito ${fmtNumeroFattura(f)}?\n\nOnly if you have NOT uploaded it to AdE. The fattura it cancels becomes valid again.`
            + (isLatest ? '' : `\n\nCareful: it is not the year's last number, so number ${f.numero} will stay empty in the numbering.`)
        : f.source === 'manual'
        ? `Remove fattura ${fmtNumeroFattura(f)} from the register?\n\nNothing changes on AdE.`
            + (f.legacy_payment_id ? '\nIt goes back to the «to import» list, so you can import it again with the right data.' : '')
        : `Delete fattura ${fmtNumeroFattura(f)}?\n\nOnly if you have NOT uploaded it to AdE.`
            + (isLatest ? '' : `\n\nCareful: it is not the year's last fattura, so number ${f.numero} will stay empty in the numbering.`);
    if (!confirm(msg)) return;
    if (fatturaIsNc(f) && !(await restoreCancelledFattura(f))) return;
    // Its own published PDF goes too — but not an imported one's, which is
    // still the old entry's file (shown again once re-imported).
    if (f.pdf_token && !f.legacy_payment_id) {
        try { await unpublishFatturaPdf(f); } catch (e) { console.error('Could not remove published PDF:', e); }
    }
    const { error } = await supabaseClient.from('fatture').update({ deleted_at: new Date().toISOString() }).eq('id', id);
    if (error) { alert('Could not delete: ' + error.message); return; }
    fattureList = fattureList.filter((x) => x.id !== id);
    closeFatturaModal();
    refreshFattureViews();
}

// ---------- nota di credito (TD04, nota_credito.sql) ----------
// An accepted fattura can't change at AdE: a wrong name or amount is fixed
// with a nota di credito for the full amount, then a new fattura for the same
// payment. Only for a fattura made here for a payment; one added by hand was
// made outside the app, so its nota di credito is made on the AdE site.
function fatturaNcReady() { return fattureList.some((f) => 'tipo_documento' in f); }
function fatturaCanCancel(f) {
    return !!f && fatturaNcReady() && !fatturaIsNc(f) && !f.annullata_da && f.status === 'accepted' && f.source !== 'manual' && !!f.transaction_id;
}
let ncSaveInProgress = false;
async function createNotaDiCredito(id) {
    const f = fattureList.find((x) => x.id === id);
    if (!fatturaCanCancel(f) || ncSaveInProgress) return;
    const settingsProblems = fatturaSettingsProblems(fatturaSettings);
    if (settingsProblems.length) { alert('First complete the fattura Settings:\n- ' + settingsProblems.join('\n- ')); return; }
    const today = formatLocalDate(new Date());
    const anno = Number(today.slice(0, 4));
    const numero = nextFatturaNumber(anno, 'TD04');
    const nr = `${numero}/${String(anno).slice(-2)}`;
    if (!confirm(`Cancel fattura ${fmtNumeroFattura(f)} (€${moneyIt(f.importo)}, ${f.recipient_cognome} ${f.recipient_nome}) with a nota di credito?\n\n`
        + `The app makes nota di credito ${nr}, dated today, for the full amount, and downloads its XML: upload it to AdE like a fattura.\n`
        + 'Then you make the new correct fattura for the same payment.')) return;
    const row = {
        anno, numero, data_fattura: today, student_id: f.student_id, transaction_id: null, source: 'app',
        recipient_type: f.recipient_type, recipient_nome: f.recipient_nome, recipient_cognome: f.recipient_cognome, recipient_cf: f.recipient_cf,
        recipient_via: f.recipient_via, recipient_civico: f.recipient_civico, recipient_cap: f.recipient_cap,
        recipient_comune: f.recipient_comune, recipient_provincia: f.recipient_provincia,
        importo: f.importo,
        descrizione: `Storno totale della fattura n. ${fmtNumeroFattura(f)} del ${String(f.data_fattura).slice(0, 10).split('-').reverse().join('/')}`,
        tipo_documento: 'TD04', collegata_id: f.id, revision: 0, status: 'created', status_updated_at: new Date().toISOString()
    };
    row.xml = buildFatturaXml(fatturaSettings, row);
    row.file_name = fatturaFileName(fatturaSettings, row);
    ncSaveInProgress = true;
    try {
        const { data: nc, error } = await supabaseClient.from('fatture').insert(row).select().single();
        if (error) throw error;
        // Release the payment(s) so the new fattura can take them; the student
        // stops seeing the cancelled fattura (its published PDF goes).
        const oldToken = f.pdf_token;
        const release = {
            annullata_da: nc.id, orig_transaction_id: f.transaction_id, orig_extra_transaction_ids: fatturaExtraIds(f),
            transaction_id: null, extra_transaction_ids: [], pdf_token: null
        };
        const { error: e2 } = await supabaseClient.from('fatture').update(release).eq('id', f.id);
        if (e2) {
            await supabaseClient.from('fatture').update({ deleted_at: new Date().toISOString() }).eq('id', nc.id);
            throw e2;
        }
        if (oldToken) { try { await unpublishFatturaPdf({ pdf_token: oldToken }); } catch (e) { console.error('Could not remove published PDF:', e); } }
        fattureList.unshift(nc);
        Object.assign(f, release);
        downloadFatturaXml(nc.id);   // like every fattura: its XML downloads at once
        refreshFattureViews();
        openNcNextStep(f, nc);
    } catch (e) {
        const msg = String(e?.message || e);
        alert(/duplicate|unique/i.test(msg) ? 'This number is already used. Refresh the page and try again.' : 'Could not make the nota di credito: ' + msg);
    } finally {
        ncSaveInProgress = false;
    }
}
function openNcNextStep(f, nc) {
    const txId = f.orig_transaction_id;
    openFatturaModalShell(`Nota di credito ${fmtNumeroFattura(nc)} made`, `Fattura ${fmtNumeroFattura(f)} is cancelled`);
    document.getElementById('fatturaModalBody').innerHTML = `
        <div style="font-size:0.88em; line-height:1.6;">
            <p style="margin-top:0;">✅ Its XML was downloaded: <b>upload it to AdE</b> like any fattura, then mark it <b>Uploaded to AdE</b>. (Or wait and upload it together with the new fattura: «All XML (ZIP)» in the yellow box of the Fatture tab.)</p>
            <p>The student no longer sees fattura ${fmtNumeroFattura(f)}. They will see the new one once it is accepted.</p>
            <div style="padding:10px 12px; border-radius:var(--radius-sm); background:var(--warning-soft); border-left:4px solid var(--warning, #d97706);">
                <b>Now the new correct fattura, for the same payment:</b>
                <ol style="margin:6px 0 0 18px; padding:0;">
                    <li><b>Wrong name or codice fiscale?</b> First correct it in the student's details (or the parent's).</li>
                    <li><b>Wrong amount?</b> First correct the amount of the payment in the student's payments (the payment is no longer locked).</li>
                    <li>Then press <b>Make the new fattura</b> (here, or later on the payment / in «To do»).</li>
                </ol>
            </div>
        </div>`;
    document.getElementById('fatturaModalFooter').innerHTML = `
        <div style="display:flex; gap:8px; margin-left:auto; flex-wrap:wrap;">
            <button class="btn btn-outline" onclick="closeFatturaModal()">Later</button>
            ${txId ? `<button class="btn btn-primary" onclick="closeFatturaModal(); openFatturaFromTransaction(${txId});">Make the new fattura</button>` : ''}
        </div>`;
}
// Deleting a nota di credito that was never uploaded: the fattura it
// cancelled becomes valid again, with its payment(s) and published PDF.
async function restoreCancelledFattura(nc) {
    const f = fattureList.find((x) => x.id === nc.collegata_id);
    if (!f) return true;
    const txId = f.orig_transaction_id;
    const taken = txId && fatturaForTransaction(txId);
    if (taken) { alert(`The payment already has the new fattura ${fmtNumeroFattura(taken)}. Delete that one first (only if not uploaded).`); return false; }
    const back = {
        annullata_da: null, transaction_id: txId || null, extra_transaction_ids: f.orig_extra_transaction_ids || [],
        orig_transaction_id: null, orig_extra_transaction_ids: []
    };
    if (f.status === 'accepted') {
        try { back.pdf_token = await publishFatturaPdf({ ...f, ...back }); } catch (e) { console.error('Could not publish the PDF again:', e); }
    }
    const { error } = await supabaseClient.from('fatture').update(back).eq('id', f.id);
    if (error) { alert('Could not restore fattura ' + fmtNumeroFattura(f) + ': ' + error.message); return false; }
    Object.assign(f, back);
    return true;
}

// ---------- old payments (before the app, fees_paid) of 2026 ----------
// Read-only rows of the old system. Each one either has a hand-added fattura
// (the app suggests which, see oldPaymentsToInvoice), gets a new fattura
// (dated today: a fattura can't be backdated, never shown to the student),
// or is «not needed» (fattura_old_skips). The user wants no «Not needed» button:
// ignored ones are put there on request, from outside the screen.
// fatture_old_payments.sql.
const OLD_PAY_FROM = '2026-01-01';
const OLD_PAY_FEE = 30; // the monthly fee in the old system (user, 2026-11-08)
let oldPaymentsReady = false;
let fattureOldSkips = new Set();
function oldPaymentKey(r) {
    const sid = r.studentid ?? r.studentId ?? r.student_id;
    return r.id != null ? `id:${r.id}` : `s${sid}:${String(r.paiddate ?? r.paidDate ?? r.paid_date ?? '').slice(0, 10)}`;
}
function fatturaOldKeys(f) { return Array.isArray(f && f.old_payment_keys) ? f.old_payment_keys : []; }
function oldPaymentsList() {
    if (typeof oldPayments === 'undefined') return [];
    const to = typeof CUTOVER_DATE !== 'undefined' ? CUTOVER_DATE : '2026-09-02';
    const rows = oldPayments.map((r) => {
        const sid = r.studentid ?? r.studentId ?? r.student_id;
        const s = students.find((x) => String(x.id) === String(sid));
        const date = String(r.paiddate ?? r.paidDate ?? r.paid_date ?? '').slice(0, 10);
        const known = r.amount != null && r.amount !== '' && Number(r.amount) > 0;
        // Many old rows never saved their amount: it was the monthly fee then, €30.
        return { key: oldPaymentKey(r), s, date, month: String(r.month ?? r.feeMonth ?? r.fee_month ?? '').slice(0, 7), paid: !!(r.ispaid ?? r.isPaid ?? r.is_paid), amount: known ? Number(r.amount) : OLD_PAY_FEE, known };
    }).filter((p) => p.paid && p.s && p.date && p.date >= OLD_PAY_FROM && p.date < to);
    // One payment = one student on one day. The old system made a row per month
    // paid (two months at once = two rows, one payment) and sometimes saved the
    // same month twice: different months add up, a repeated month counts once.
    const groups = new Map();
    rows.forEach((p) => {
        const g = groups.get(`${p.s.id}|${p.date}`) || groups.set(`${p.s.id}|${p.date}`, { key: p.key, keys: [], s: p.s, date: p.date, months: new Map(), known: true }).get(`${p.s.id}|${p.date}`);
        g.keys.push(p.key);
        if (!p.known) g.known = false;
        if (!g.months.has(p.month)) g.months.set(p.month, p.amount);
    });
    return [...groups.values()].map((g) => ({
        key: g.key, keys: g.keys, s: g.s, date: g.date, known: g.known,   // known: the amount was saved
        months: [...g.months.keys()].filter(Boolean).sort(),
        amount: [...g.months.values()].reduce((sum, a) => sum + a, 0)
    }));
}
// The date of the old payment(s) a fattura covers (for income by payment date)
function fatturaOldPaymentDate(f) {
    const keys = fatturaOldKeys(f);
    if (!keys.length) return null;
    const ds = oldPaymentsList().filter((p) => p.keys.some((k) => keys.includes(k))).map((p) => p.date).sort();
    return ds[0] || null;
}
// Can this student get a fattura now (CF, address, parent's data)?
function oldPaymentDataOk(s) {
    const today = formatLocalDate(new Date());
    const d = { ...fatturaRecipientFor(s, today), importo: 1, descrizione: 'x', data_fattura: today, numero: 1 };
    return fatturaDataChecks(d).problems.length === 0;
}
// Waiting ones (no fattura, not skipped), each with the hand-added fattura of
// 2026 that probably covers it: same student (or parent's CF), the same
// amount first, then the nearest date before OR after (the old date is often
// the day it was marked paid, not the day of the payment). One fattura is
// suggested for one payment only. Students whose details are incomplete are
// left out, unless a hand-added fattura already covers them.
function oldPaymentsToInvoice() {
    const linked = new Set(fattureList.flatMap(fatturaOldKeys));
    const waiting = oldPaymentsList().filter((p) => !p.keys.some((k) => linked.has(k) || fattureOldSkips.has(k))).sort((a, b) => a.date.localeCompare(b.date));
    const used = new Set();
    const norm = (x) => String(x || '').trim().toUpperCase();
    const days = (a, b) => Math.abs(new Date(a + 'T12:00:00') - new Date(String(b).slice(0, 10) + 'T12:00:00')) / 86400000;
    // Cancelled even if not linked: a nota di credito made on the AdE site (added
    // here by hand) has no link to its fattura. Same CF and amount, same year,
    // dated on or after it = that fattura is cancelled (e.g. fattura 1/26 + nota 1/26).
    // One nota cancels one fattura: the latest one before it with that CF and amount.
    const cancelledIds = new Set();
    fattureList.filter((n) => fatturaIsNc(n) && n.status !== 'rejected').forEach((n) => {
        if (n.collegata_id) { cancelledIds.add(n.collegata_id); return; }
        const f = fattureList.filter((x) => !fatturaIsNc(x) && x.anno === n.anno && !cancelledIds.has(x.id)
            && norm(x.recipient_cf) === norm(n.recipient_cf) && Math.abs(Number(x.importo) - Number(n.importo)) < 0.01
            && String(x.data_fattura).slice(0, 10) <= String(n.data_fattura).slice(0, 10))
            .sort((a, b) => String(b.data_fattura).localeCompare(String(a.data_fattura)))[0];
        if (f) cancelledIds.add(f.id);
    });
    const cancelled = (f) => cancelledIds.has(f.id);
    const all = waiting.map((p) => {
        const an = getStudentAnagrafica(p.s);
        const cfs = [norm(an.cf), norm(an.parentCf)].filter(Boolean);
        const cands = fattureList.filter((f) => !fatturaIsNc(f) && f.status !== 'rejected' && !f.annullata_da && !cancelled(f) && !f.transaction_id
            && !fatturaOldKeys(f).length && !used.has(f.id) && f.anno === Number(p.date.slice(0, 4))
            && (f.student_id === p.s.id || cfs.includes(norm(f.recipient_cf)))
            && days(p.date, f.data_fattura) <= 150)
            .sort((a, b) => {
                const sameA = Math.abs(Number(a.importo) - p.amount) < 0.01, sameB = Math.abs(Number(b.importo) - p.amount) < 0.01;
                // amount saved: same amount first; not saved (€30 is only the fee): nearest date first
                const byDate = days(p.date, a.data_fattura) - days(p.date, b.data_fattura);
                return p.known ? (sameB - sameA) || byDate : byDate || (sameB - sameA);
            });
        const guess = cands[0] || null;
        if (guess) used.add(guess.id);
        return { ...p, guess, dataOk: oldPaymentDataOk(p.s) };
    });
    const shown = all.filter((p) => p.guess || p.dataOk);
    shown.hiddenCount = all.length - shown.length;
    return shown;
}
function oldPaymentsCardHtml() {
    if (!oldPaymentsReady || typeof oldPayments === 'undefined') return '';
    const list = oldPaymentsToInvoice();
    if (!list.length) return '';
    const row = (p) => `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:8px 0; border-top:1px solid var(--border-soft); font-size:0.85em;">
            <span style="flex:1; min-width:200px;"><b>${dateIt(p.date)}</b> · ${escapeHtml(p.s.name)} · €${moneyIt(p.amount)}${p.months.length > 1 ? ` <span style="color:var(--ink-faint);">· ${p.months.length} months (${p.months.map((m) => m.split('-').reverse().join('/')).join(', ')})</span>` : ''}
                ${p.guess ? `<div style="font-size:0.9em; color:var(--success); margin-top:2px;">Probably fattura <b>${fmtNumeroFattura(p.guess)}</b> of ${dateIt(p.guess.data_fattura)} (€${moneyIt(p.guess.importo)}, ${escapeHtml(p.guess.recipient_cognome || '')} ${escapeHtml(p.guess.recipient_nome || '')})</div>` : ''}</span>
            <span style="display:flex; gap:6px; flex-wrap:wrap;">
                ${p.guess ? `<button class="btn btn-success btn-sm" onclick="linkOldPayment('${escapeHtml(p.key)}', ${p.guess.id})">Yes, it's ${fmtNumeroFattura(p.guess)}</button>` : ''}
                ${p.dataOk ? `<button class="btn ${p.guess ? 'btn-outline' : 'btn-primary'} btn-sm" onclick="makeFatturaForOldPayment('${escapeHtml(p.key)}')">Make fattura</button>` : ''}
            </span>
        </div>`;
    const guessed = list.filter((p) => p.guess).length;
    return `
        <details class="card" style="padding:14px 16px; margin-bottom:14px;" open>
            <summary style="cursor:pointer; font-weight:700; font-size:0.92em;">Old payments 2026, before the app: ${list.length} without fattura${guessed ? ` · ${guessed} probably already invoiced` : ''}</summary>
            <div style="font-size:0.8em; color:var(--ink-soft); margin:8px 0 4px;">Payments of the old system (Jan–Aug 2026). «Yes, it's …» links the fattura you already made by hand. «Make fattura» makes a new one dated today (a fattura can't be backdated). «Yes» only adds a note to that fattura: its number, PDF and what the student sees stay the same. A fattura made here stays in your register only: not shown to the student, not counted in Income &amp; Expense (the money came in before the app).${list.hiddenCount ? ` <b>${list.hiddenCount} hidden: student details incomplete</b> (codice fiscale or address, see Students → Controllo dati).` : ''}</div>
            ${list.map(row).join('')}
        </details>`;
}
async function linkOldPayment(key, fatturaId) {
    const f = fattureList.find((x) => x.id === fatturaId);
    if (!f) return;
    const p = oldPaymentsList().find((x) => x.key === key);   // all the rows of that payment
    const keys = [...new Set([...fatturaOldKeys(f), ...(p ? p.keys : [key])])];
    const { error } = await supabaseClient.from('fatture').update({ old_payment_keys: keys }).eq('id', f.id);
    if (error) { alert('Could not save: ' + error.message); return; }
    f.old_payment_keys = keys;
    refreshFattureViews();
}
// No button calls these (see above): kept to mark / restore from the console.
async function skipOldPayment(key) {
    const { error } = await supabaseClient.from('fattura_old_skips').upsert({ payment_key: key }, { onConflict: 'payment_key' });
    if (error) { alert('Could not save: ' + error.message); return; }
    fattureOldSkips.add(key);
    refreshFattureViews();
}
async function unskipOldPayment(key) {
    const { error } = await supabaseClient.from('fattura_old_skips').delete().eq('payment_key', key);
    if (error) { alert('Could not save: ' + error.message); return; }
    fattureOldSkips.delete(key);
    refreshFattureViews();
}
function makeFatturaForOldPayment(key) {
    if (!fatturaFeatureReady()) return;
    const p = oldPaymentsList().find((x) => x.key === key);
    if (!p) return;
    const settingsProblems = fatturaSettingsProblems(fatturaSettings);
    if (settingsProblems.length) { alert('First complete the fattura Settings:\n- ' + settingsProblems.join('\n- ')); openFatturaSettings(); return; }
    const plan = planFatturaForPayment({ created_at: p.date, amount: p.amount }, p.s);
    if (plan.risk) { alert(plan.risk.msg); return; }
    const anno = Number(plan.d.data_fattura.slice(0, 4));
    fatturaDraft = {
        mode: 'create', student_id: p.s.id, transaction_id: null, source: 'app',
        anno, numero: nextFatturaNumber(anno), revision: 0, ...plan.d,
        old_payment_keys: p.keys, paymentDate: p.date
    };
    openFatturaModalShell('New fattura (old payment)', `${p.s.name} · paid €${moneyIt(p.amount)} on ${dateIt(p.date)}`);
    renderFatturaForm();
}

// ---------- settings ----------
function openFatturaSettings() {
    if (!fatturaFeatureReady()) return;
    const st = fatturaSettings || {};
    const v = (x) => escapeHtml(x == null ? '' : String(x));
    const opt = (list, cur) => Object.keys(list).map((k) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${k} — ${escapeHtml(list[k])}</option>`).join('');
    document.getElementById('fatturaSettingsBody').innerHTML = `
        <p style="font-size:0.84em; color:var(--ink-soft); margin-top:0;">Filled in once, used on every fattura. Copy the data from your last fattura accepted by AdE.</p>
        <div class="section-label" style="margin-top:0;">Studio («cedente»)</div>
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:1;"><label>First name («Nome»)</label><input id="fsNome" value="${v(st.nome)}"></div>
            <div class="field" style="flex:1;"><label>Last name («Cognome»)</label><input id="fsCognome" value="${v(st.cognome)}"></div>
        </div>
        <div class="field"><label>Company name («Denominazione», only for a company; otherwise empty)</label><input id="fsDenominazione" value="${v(st.denominazione)}"></div>
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:1;"><label>Partita IVA</label><input id="fsPartitaIva" maxlength="11" value="${v(st.partita_iva)}"></div>
            <div class="field" style="flex:1;"><label>Codice fiscale</label><input id="fsCodiceFiscale" maxlength="16" style="text-transform:uppercase;" value="${v(st.codice_fiscale)}"></div>
        </div>
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:2;"><label>Tax regime («Regime fiscale»)</label><select id="fsRegime">${opt(REGIME_LABELS, st.regime_fiscale || 'RF19')}</select></div>
            <div class="field" style="flex:1;"><label>ATECO code</label><input id="fsAteco" placeholder="85.52.01" value="${v(st.codice_ateco)}" ${'codice_ateco' in st ? '' : 'disabled title="Run fattura_settings_ateco.sql in Supabase first"'}></div>
        </div>
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:2;"><label>IBAN (shown to students for bonifico)</label><input id="fsIban" maxlength="34" style="text-transform:uppercase;" placeholder="IT00X0000000000000000000000" value="${v(st.iban)}" ${'iban' in st ? '' : 'disabled title="Run studio_bank.sql in Supabase first"'}></div>
            <div class="field" style="flex:1;"><label>Account holder</label><input id="fsIbanHolder" placeholder="Surname Name" value="${v(st.iban_holder)}" ${'iban_holder' in st ? '' : 'disabled title="Run studio_bank.sql in Supabase first"'}></div>
        </div>
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:3;"><label>Street («Via»)</label><input id="fsIndirizzo" value="${v(st.indirizzo)}"></div>
            <div class="field" style="flex:1;"><label>House no.</label><input id="fsCivico" value="${v(st.numero_civico)}"></div>
        </div>
        <div class="field"><label>Town («Comune»)</label><input id="fsComune" placeholder="Type and pick from the list…"></div>
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:1;"><label>Provincia</label><input id="fsProvincia" maxlength="2"></div>
            <div class="field" style="flex:1;"><label>CAP (postcode)</label><input id="fsCap"></div>
        </div>
        <div class="section-label">IVA</div>
        <div class="field"><label>«Natura» (VAT 0%)</label><select id="fsNatura">${opt(NATURA_LABELS, st.natura || 'N2.2')}</select></div>
        <div class="field"><label>«Riferimento normativo» (optional)</label><input id="fsRifNormativo" maxlength="100" value="${v(st.riferimento_normativo)}"></div>
        <div class="section-label">Texts (printed on the fattura, in Italian)</div>
        <div class="field"><label>Description for adults</label><input id="fsDescAdulti" maxlength="200" value="${v(st.descrizione_adulti || 'corso di danza')}"></div>
        <div class="field"><label>Description for under-18s ({allievo} = the student's name)</label><input id="fsDescMinori" maxlength="200" value="${v(st.descrizione_minori || 'corso di danza (per bambini - {allievo})')}"></div>
        <label style="display:flex; align-items:center; gap:8px; font-size:0.86em; font-weight:600; margin-bottom:8px; cursor:pointer;">
            <input type="checkbox" id="fsIncludeCausale" ${st.include_causale ? 'checked' : ''} style="width:16px; height:16px; margin:0;"> Add the «causale»
        </label>
        <div class="field"><label>«Causale»</label><input id="fsCausale" maxlength="200" value="${v(st.causale)}"></div>
        <div class="field"><label>Note at the bottom of the PDF</label><input id="fsPdfFooter" maxlength="200" value="${v(st.pdf_footer)}"></div>
        <div class="section-label">Numbering</div>
        <div style="display:flex; gap:10px;">
            <div class="field" style="flex:1;"><label>Next free number</label><input id="fsStartNumber" type="number" min="1" value="${v(st.start_number || '')}" placeholder="10"></div>
            <div class="field" style="flex:1;"><label>…in the year</label><input id="fsStartYear" type="number" min="2020" value="${v(st.start_year || new Date().getFullYear())}"></div>
        </div>
        <div style="font-size:0.78em; color:var(--ink-faint);">If the last fattura on AdE is 9/26, write 10 and 2026. Fatture added to the register count anyway.</div>
        <div class="section-label">To invoice</div>
        <div class="field"><label>Invoice payments from</label><input id="fsInvoiceFrom" type="date" value="${v(String(st.invoice_from || FATTURE_FROM_DEFAULT).slice(0, 10))}" ${fatturaTodoReady ? '' : 'disabled'}></div>
        <div style="font-size:0.78em; color:var(--ink-faint);">Payments from this date on without a fattura appear in «To invoice».${fatturaTodoReady ? '' : ' (Run fatture_todo.sql to change it.)'}</div>`;
    const A = window.Anagrafica;
    const c = document.getElementById('fsComune'), p = document.getElementById('fsProvincia'), cap = document.getElementById('fsCap');
    A.attachComunePicker(c, p, cap, null);
    A.setComuneValue(c, p, cap, st.comune, st.provincia, st.cap);
    document.getElementById('fatturaSettingsModal').style.display = 'flex';
}
function closeFatturaSettings() { document.getElementById('fatturaSettingsModal').style.display = 'none'; }
async function saveFatturaSettings() {
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const st = {
        id: 1,
        nome: val('fsNome').toUpperCase(), cognome: val('fsCognome').toUpperCase(), denominazione: val('fsDenominazione') || null,
        partita_iva: val('fsPartitaIva'), codice_fiscale: window.Anagrafica.normalizeCf(val('fsCodiceFiscale')),
        regime_fiscale: val('fsRegime'),
        indirizzo: val('fsIndirizzo').toUpperCase(), numero_civico: val('fsCivico'),
        comune: val('fsComune').toUpperCase(), provincia: val('fsProvincia').toUpperCase(), cap: val('fsCap'),
        natura: val('fsNatura'), riferimento_normativo: val('fsRifNormativo') || null,
        descrizione_adulti: val('fsDescAdulti') || 'corso di danza',
        descrizione_minori: val('fsDescMinori') || 'corso di danza (per bambini - {allievo})',
        include_causale: document.getElementById('fsIncludeCausale').checked,
        causale: val('fsCausale') || null,
        pdf_footer: val('fsPdfFooter') || null,
        start_number: Number(val('fsStartNumber')) || 1,
        start_year: Number(val('fsStartYear')) || new Date().getFullYear(),
        updated_at: new Date().toISOString()
    };
    if (fatturaTodoReady) st.invoice_from = val('fsInvoiceFrom') || FATTURE_FROM_DEFAULT;
    // only once fattura_settings_ateco.sql has added the column (else the save would fail)
    if (fatturaSettings && 'codice_ateco' in fatturaSettings) st.codice_ateco = val('fsAteco') || null;
    // only once studio_bank.sql has added the columns
    if (fatturaSettings && 'iban' in fatturaSettings) {
        st.iban = (val('fsIban') || '').replace(/\s+/g, '').toUpperCase() || null;
        st.iban_holder = val('fsIbanHolder') || null;
        if (st.iban && !/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(st.iban) && !confirm(`The IBAN «${st.iban}» does not look right. Save anyway?`)) return;
    }
    const problems = fatturaSettingsProblems(st);
    if (problems.length && !confirm('Missing or not valid:\n- ' + problems.join('\n- ') + "\n\nSave anyway? (You can't create fatture until they are correct.)")) return;
    const { error } = await supabaseClient.from('fattura_settings').upsert(st, { onConflict: 'id' });
    if (error) { alert('Could not save: ' + error.message); return; }
    fatturaSettings = st;
    closeFatturaSettings();
    refreshFattureViews();
}

// ---------- register (Fatture tab) ----------
function refreshFattureViews() {
    renderFattureTab();
    if (typeof renderPaymentHistory === 'function') renderPaymentHistory(); // Collections badges + totals
    if (typeof currentViewingStudentId !== 'undefined' && currentViewingStudentId) {
        const s = students.find((x) => x.id === currentViewingStudentId);
        if (s) renderStudentViewModal(s);
    }
}
// ---------- «Da fatturare» / «Fatturati» ----------
function fattureFromDate() {
    return String((fatturaSettings && fatturaSettings.invoice_from) || FATTURE_FROM_DEFAULT).slice(0, 10);
}
// Recharges since fattureFromDate() without a fattura, grouped by student.
// Done = on AdE (Uploaded / Accepted). An XML only created, or a rejected
// fattura, still needs work: the payment stays in «To invoice».
function fatturaIsDone(f) { return !!f && (f.status === 'accepted' || f.status === 'uploaded'); }
function rechargesToInvoice(year) {
    const from = fattureFromDate();
    const rows = (typeof v2CreditTransactions === 'undefined' ? [] : v2CreditTransactions)
        .filter((t) => t.type === 'recharge' && !t.deleted_at && t.id && String(t.created_at).slice(0, 10) >= from)
        .filter((t) => !year || String(t.created_at).slice(0, 4) === String(year))
        .filter((t) => !fatturaIsDone(fatturaForTransaction(t.id)))
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    // shares of one payment going to the same CF become one unit (amount = their total)
    const units = [], seen = new Set();
    rows.forEach((t) => {
        if (seen.has(t.id)) return;
        const f = fatturaForTransaction(t.id);
        const bundle = f ? rows.filter((x) => fatturaForTransaction(x.id) === f) : fatturaBundleFor(t).filter((x) => rows.includes(x));
        bundle.forEach((x) => seen.add(x.id));
        units.push(bundle.length > 1 ? { ...bundle[0], amount: bundle.reduce((sum, x) => sum + Number(x.amount || 0), 0), _bundle: bundle } : t);
    });
    const groups = new Map();
    units.forEach((t) => {
        if (!groups.has(t.student_id)) groups.set(t.student_id, { student: students.find((x) => x.id === t.student_id), txs: [] });
        groups.get(t.student_id).txs.push(t);
    });
    // Payments that still get their own date (≤12 days) first, oldest first;
    // late ones (dated today) last — making a late one first would push every
    // earlier in-time payment to today's date.
    const today = formatLocalDate(new Date());
    const late = (t) => daysBetween(String(t.created_at).slice(0, 10), today) > FATTURA_PAYMENT_DATE_DAYS;
    const order = (a, b) => (late(a) - late(b)) || String(a.created_at).localeCompare(String(b.created_at));
    const list = [...groups.values()];
    list.forEach((g) => g.txs.sort(order));
    return list.sort((a, b) => order(a.txs[0], b.txs[0]));
}
// Fatture must go in date order: making one while another waiting payment
// would get an earlier date pushes that one to a later date. Only a warning —
// a payment can be held (e.g. to merge) or made later; it's legal either way.
function waitingFatturaPlans(groups) {
    const out = [];
    (groups || rechargesToInvoice()).forEach((g) => g.txs.forEach((t) => {
        if (!g.student || fatturaForTransaction(t.id)) return;
        const plan = planFatturaForPayment(t, g.student);
        if (plan.risk) return; // can't be made today anyway («next one tomorrow»)
        out.push({ t, student: g.student, date: plan.d.data_fattura });
    }));
    return out;
}
function fatturaOrderBlocker(txId, plans) {
    plans = plans || waitingFatturaPlans();
    const ids = (p) => (p.t._bundle || [p.t]).map((x) => x.id);
    const mine = plans.find((p) => ids(p).includes(txId));
    if (!mine) return null;
    const first = plans.filter((p) => p !== mine && p.date < mine.date)
        .sort((a, b) => a.date.localeCompare(b.date) || String(a.t.created_at).localeCompare(String(b.t.created_at)))[0];
    if (!first) return null;
    const paid = dateIt(String(first.t.created_at).slice(0, 10));
    return {
        badge: `make ${paid} (${first.student.name}) first`,
        msg: `${first.student.name}'s payment of ${paid} is still waiting. If you make this one first, theirs will get a later date (fine if made within 12 days of the payment).`
    };
}
// Students with fatture dated since fattureFromDate(), plus how many recharges still miss one.
function studentsInvoiced(year) {
    const from = fattureFromDate();
    const missing = new Map(rechargesToInvoice().map((g) => [g.student?.id, g.txs.length]));
    const map = new Map();
    fattureList.filter((f) => f.student_id && fatturaIsDone(f) && String(f.data_fattura).slice(0, 10) >= from
        && (!year || String(f.data_fattura).slice(0, 4) === String(year))).forEach((f) => {
        if (!map.has(f.student_id)) map.set(f.student_id, { student: students.find((x) => x.id === f.student_id), count: 0, total: 0 });
        const g = map.get(f.student_id);
        g.count++; g.total += Number(f.importo || 0);
    });
    return [...map.values()].map((g) => ({ ...g, missing: missing.get(g.student?.id) || 0 }))
        .sort((a, b) => String(a.student?.name || '').localeCompare(String(b.student?.name || '')));
}
function setFattureTodoView(v) { fattureTodoView = v; renderFattureTab(); }
// Fatture of a student not linked to any payment (typically «Add fattura already
// issued»): they can be linked from «To invoice» so the payment counts as invoiced.
function unlinkedFattureOf(studentId) {
    return fattureList.filter((f) => f.student_id === studentId && !f.transaction_id);
}
function openLinkFattura(txId) {
    const t = v2CreditTransactions.find((x) => x.id === txId);
    if (!t) return;
    const s = students.find((x) => x.id === t.student_id);
    const list = unlinkedFattureOf(t.student_id)
        .sort((a, b) => (Number(b.importo) === Number(t.amount)) - (Number(a.importo) === Number(t.amount)) || String(b.data_fattura).localeCompare(String(a.data_fattura)));
    taxModal('Link an existing fattura',
        `<p style="font-size:0.86em; margin-top:0;">Payment of <b>${escapeHtml(s ? s.name : '')}</b>: ${dateIt(String(t.created_at).slice(0, 10))} · <b>€${moneyIt(t.amount)}</b>. Which fattura already covers it?</p>
        ${list.map((f) => `
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:8px 0; border-top:1px solid var(--border-soft); font-size:0.86em;">
                <span><b>${fmtNumeroFattura(f)}</b> · ${dateIt(f.data_fattura)} · €${moneyIt(f.importo)} · ${escapeHtml((FATTURA_STATUS[f.status] || {}).label || f.status)}
                    ${Number(f.importo) === Number(t.amount) ? '<span class="badge badge-success">same amount</span>' : ''}</span>
                <button class="btn btn-primary btn-sm" onclick="linkFatturaToPayment(${f.id}, ${t.id})">Link</button>
            </div>`).join('')}`,
        `<button class="btn btn-outline" style="margin-left:auto;" onclick="closeTaxModal2()">Cancel</button>`);
}
async function linkFatturaToPayment(fatturaId, txId) {
    const { error } = await supabaseClient.from('fatture').update({ transaction_id: txId }).eq('id', fatturaId);
    if (error) { alert('Could not link: ' + (/duplicate|unique/i.test(error.message) ? 'this payment already has a fattura.' : error.message)); return; }
    const f = fattureList.find((x) => x.id === fatturaId);
    if (f) f.transaction_id = txId;
    closeTaxModal2();
    refreshFattureViews();
}
// ---- Automatic linking of fatture added by hand ----
// Pairs each unlinked fattura with a payment of the SAME student and the SAME
// amount, without a fattura, at most 120 days apart — the closest dates first.
// Shown as a list to check (all ticked) before anything is saved.
function autoLinkPairs() {
    const day = (d) => new Date(String(d).slice(0, 10) + 'T12:00:00').getTime() / 86400000;
    const pairs = [];
    const usedTx = new Set();
    const byStudent = new Map();
    fattureList.filter((f) => f.student_id && !f.transaction_id).forEach((f) => {
        if (!byStudent.has(f.student_id)) byStudent.set(f.student_id, []);
        byStudent.get(f.student_id).push(f);
    });
    byStudent.forEach((fatt, sid) => {
        const pays = (typeof v2CreditTransactions === 'undefined' ? [] : v2CreditTransactions)
            .filter((t) => t.student_id === sid && t.type === 'recharge' && !t.deleted_at && t.id && !fatturaForTransaction(t.id));
        const cands = [];
        fatt.forEach((f) => pays.forEach((t) => {
            const gap = Math.abs(day(f.data_fattura) - day(t.created_at));
            if (Number(f.importo) === Number(t.amount) && gap <= 120) cands.push({ f, t, gap });
        }));
        cands.sort((a, b) => a.gap - b.gap);
        const usedF = new Set();
        cands.forEach((c) => {
            if (usedF.has(c.f.id) || usedTx.has(c.t.id)) return;
            usedF.add(c.f.id); usedTx.add(c.t.id);
            pairs.push(c);
        });
    });
    return pairs.sort((a, b) => String(a.t.created_at).localeCompare(String(b.t.created_at)));
}
function openAutoLink() {
    const pairs = autoLinkPairs();
    if (!pairs.length) { alert('No automatic match found (same student and same amount). Link the others one by one.'); return; }
    taxModal(`Link automatically (${pairs.length})`,
        `<p style="font-size:0.86em; margin-top:0;">Fatture added by hand matched to a payment of the same student with the same amount. Untick any that is wrong, then «Link selected».</p>
        ${pairs.map((c, i) => {
            const st = students.find((x) => x.id === c.t.student_id);
            return `<label style="display:flex; align-items:center; gap:10px; padding:8px 0; border-top:1px solid var(--border-soft); font-size:0.86em; cursor:pointer;">
                <input type="checkbox" class="autoLinkBox" data-i="${i}" checked style="width:18px; height:18px; margin:0;">
                <span style="flex:1;"><b>${escapeHtml(st ? st.name : '')}</b> · €${moneyIt(c.t.amount)}<br>
                <span style="color:var(--ink-soft);">payment ${dateIt(String(c.t.created_at).slice(0, 10))} → fattura <b>${fmtNumeroFattura(c.f)}</b> of ${dateIt(c.f.data_fattura)}</span></span>
            </label>`;
        }).join('')}`,
        `<div style="display:flex; gap:8px; margin-left:auto;"><button class="btn btn-outline" onclick="closeTaxModal2()">Cancel</button><button class="btn btn-primary" id="autoLinkBtn" onclick="saveAutoLink()">Link selected</button></div>`);
    autoLinkPending = pairs;
}
let autoLinkPending = [];
async function saveAutoLink() {
    const chosen = Array.from(document.querySelectorAll('.autoLinkBox:checked')).map((x) => autoLinkPending[Number(x.dataset.i)]);
    if (!chosen.length) { closeTaxModal2(); return; }
    const btn = document.getElementById('autoLinkBtn');
    btn.disabled = true;
    let ok = 0;
    for (const c of chosen) {
        const { error } = await supabaseClient.from('fatture').update({ transaction_id: c.t.id }).eq('id', c.f.id);
        if (!error) { c.f.transaction_id = c.t.id; ok++; }
    }
    closeTaxModal2();
    refreshFattureViews();
    alert(`${ok} fattur${ok === 1 ? 'a' : 'e'} linked.` + (ok < chosen.length ? ` ${chosen.length - ok} could not be linked.` : ''));
}
function fattureTodoCardHtml(year) {
    // To invoice: every pending payment, any year (a December payment
    // still shows in January). Invoiced: only the chosen year (restarts yearly).
    const todo = rechargesToInvoice();
    const done = studentsInvoiced(year);
    // fatture · students · € for each tab
    const sumTx = (groups) => ({ n: groups.reduce((n, g) => n + g.txs.length, 0), stu: groups.length, eur: groups.reduce((e, g) => e + g.txs.reduce((x, t) => x + Number(t.amount || 0), 0), 0) });
    const todoS = sumTx(todo);
    const doneS = { n: done.reduce((n, g) => n + g.count, 0), stu: done.length, eur: done.reduce((e, g) => e + g.total, 0) };
    const view = fattureTodoView === 'done' ? 'done' : 'todo';
    const orderPlans = view === 'todo' ? waitingFatturaPlans(todo) : [];
    const today = formatLocalDate(new Date());
    // 12 days to issue the fattura after the payment
    const dueBadge = (t) => {
        const age = daysBetween(String(t.created_at).slice(0, 10), today);
        const left = FATTURA_DEADLINE_DAYS - age;
        return left < 0 ? ` <span class="badge badge-danger">${-left} day${left === -1 ? '' : 's'} late</span>`
            : ` <span class="badge badge-neutral">${left === 0 ? 'last day' : `${left} day${left === 1 ? '' : 's'} left`}</span>`;
    };
    const eur0 = (v) => '€' + (Math.round(v * 100) / 100).toLocaleString('it-IT', { maximumFractionDigits: 2 });
    const tab = (key, label, st, tip) => `<button class="btn btn-sm ${view === key ? 'btn-primary' : 'btn-outline'}" title="${tip}: ${st.n} fatture · ${st.stu} students · ${eur0(st.eur)}" onclick="setFattureTodoView('${key}')">${label}</button>`;
    const txRow = (t) => {
        const f = fatturaForTransaction(t.id);
        let state = '', buttons;
        if (f && f.status === 'rejected') {
            state = ` <span class="badge badge-danger">${fmtNumeroFattura(f)} rejected</span>`;
            buttons = `<button class="btn btn-primary btn-sm" onclick="openFatturaView(${f.id})">Open</button>`;
        } else if (f) { // XML created, not uploaded to AdE yet
            state = ` <span class="badge badge-warning">${fmtNumeroFattura(f)} · XML made, not uploaded yet</span>`;
            if (t._bundle && !t.payment_group) state += ` <span class="badge badge-neutral">joined: ${escapeHtml(joinedPaymentsText(t._bundle))}</span>`;
            buttons = `<button class="btn btn-outline btn-sm" onclick="downloadFatturaXml(${f.id})">${iconLabel('download', 'XML', 13)}</button>
                <button class="btn btn-success btn-sm" onclick="setFatturaStatus(${f.id}, 'accepted', true)">${iconLabel('check-circle', 'Uploaded to AdE', 13)}</button>`;
        } else {
            const unlinked = unlinkedFattureOf(t.student_id);
            const same = unlinked.find((x) => Number(x.importo) === Number(t.amount));
            if (same) state = ` <span class="badge badge-neutral">${fmtNumeroFattura(same)} · €${moneyIt(same.importo)} added by hand, not linked</span>`;
            const st = students.find((x) => x.id === t.student_id);
            const risk = st && planFatturaForPayment(t, st).risk;
            if (t.payment_group) {
                const all = paymentGroupRows(t);
                state += ` <span class="badge badge-neutral" title="One payment of €${moneyIt(paymentGroupTotal(t))}: ${escapeHtml(paymentShareText(all))}">${t._bundle ? `shared payment: ${escapeHtml(paymentShareText(t._bundle))}` : `shared payment €${moneyIt(paymentGroupTotal(t))}`}</span>`;
            }
            if (risk) state += ` <span class="badge badge-neutral" title="${escapeHtml(risk.msg)}">next one tomorrow</span>`;
            const blocker = !risk && fatturaOrderBlocker(t.id, orderPlans);
            if (blocker) state += ` <span class="badge badge-neutral" title="${escapeHtml(blocker.msg)}">${escapeHtml(blocker.badge)}</span>`;
            const why = risk ? risk.msg : ''; // the order hint only warns (confirm on click)
            buttons = `${unlinked.length ? `<button class="btn btn-outline btn-sm" onclick="openLinkFattura(${t.id})">Link existing fattura</button>` : ''}
                <button class="btn btn-primary btn-sm" onclick="openFatturaFromTransaction(${t.id})" ${why ? `disabled title="${escapeHtml(why)}"` : ''}>Make fattura</button>`;
        }
        return `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:5px 0 5px 12px; font-size:0.85em;">
            <span>${dateIt(String(t.created_at).slice(0, 10))} · <b>€${moneyIt(t.amount)}</b>${dueBadge(t)}${state}</span>
            <span style="display:flex; gap:6px; flex-wrap:wrap;">${buttons}</span>
        </div>`;
    };
    const groupHtml = (g) => {
        const bulk = bulkPaymentsFor(g);
        // the student's data checked as the fattura would be made: ✗ = can't be made
        const checks = bulk.length ? fatturaDataChecks(fatturaDraftForPayments(g.student, bulk).draft) : { problems: [], warnings: [] };
        const bad = checks.problems.length;
        const box = bulk.length ? `<input type="checkbox" class="fattureBulkBox" data-sid="${g.student.id}" ${fattureBulkSel.has(g.student.id) && !bad ? 'checked' : ''} ${bad ? 'disabled' : ''} onchange="toggleFattureBulk(${g.student.id}, this.checked)" title="${bad ? 'Fix the student data first' : bulk.length > 1 ? `One fattura for these ${bulk.length} payments (€${moneyIt(bulk.reduce((sum, x) => sum + Number(x.amount || 0), 0))})` : 'Make this fattura with the others selected'}" style="width:18px; height:18px; margin:0; cursor:${bad ? 'not-allowed' : 'pointer'};">` : '';
        const sign = bad ? ` <span class="badge badge-danger" title="${escapeHtml(checks.problems.join(' '))}">✗ data missing</span>`
            : checks.warnings.length ? ` <span class="badge badge-warning" title="${escapeHtml(checks.warnings.join(' '))}">⚠ check data</span>` : '';
        const why = bad ? checks.problems : checks.warnings;
        return `
        <div style="padding:8px 0; border-top:1px solid var(--border-soft);">
            <div style="display:flex; align-items:center; gap:10px;">
                ${box}
                <div style="font-weight:700; font-size:0.9em; cursor:pointer;" onclick="${g.student ? `openStudentViewModal(${g.student.id})` : ''}">${escapeHtml(g.student ? g.student.name : 'Deleted student')}
                    <span style="font-weight:400; color:var(--ink-faint);">· ${g.txs.length} payment${g.txs.length === 1 ? '' : 's'}${bulk.length > 1 ? ` → 1 fattura €${moneyIt(bulk.reduce((sum, x) => sum + Number(x.amount || 0), 0))}` : ''}</span>${sign}</div>
            </div>
            ${why.length ? `<div style="font-size:0.78em; color:${bad ? 'var(--danger)' : 'var(--warning)'}; padding:2px 0 0 28px;">${escapeHtml(why.join(' '))}</div>` : ''}
            ${g.txs.map((t) => txRow(t)).join('')}
        </div>`;
    };
    let body;
    if (view === 'done') {
        body = done.length ? done.map((g) => `
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:8px 0; border-top:1px solid var(--border-soft); font-size:0.87em; cursor:pointer;" onclick="${g.student ? `openStudentViewModal(${g.student.id})` : ''}">
                <span><b>${escapeHtml(g.student ? g.student.name : 'Deleted student')}</b> · ${g.count} fattur${g.count === 1 ? 'a' : 'e'} · €${moneyIt(g.total)}</span>
                ${g.missing ? `<span class="badge badge-warning">${g.missing} missing</span>` : '<span class="badge badge-success">all invoiced ✓</span>'}
            </div>`).join('') : '<div style="font-size:0.85em; color:var(--ink-faint); padding:6px 0;">No fatture yet.</div>';
    } else {
        body = todo.length ? todo.map((g) => groupHtml(g, false)).join('')
            : '<div style="font-size:0.88em; color:var(--success); font-weight:600; padding:6px 0;">Every payment has its fattura ✓</div>';
    }
    return `
        <div class="card" style="padding:14px 16px; margin-bottom:14px;">
            <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:6px;">
                ${tab('todo', 'To invoice', todoS, 'To invoice')}
                ${tab('done', 'Invoiced', doneS, 'Invoiced')}
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; font-size:0.74em; color:var(--ink-faint); margin-bottom:8px;">
                <span style="font-size:1.25em; font-weight:700; color:var(--ink-soft);">${(() => { const st = view === 'done' ? doneS : todoS; return `${st.n} fattur${st.n === 1 ? "a" : "e"} · ${st.stu} student${st.stu === 1 ? "" : "s"} · ${eur0(st.eur)}`; })()}</span><span>Invoiced: year ${year || ''}</span>
            </div>
            ${(() => { const n = autoLinkPairs().length; return n ? `<div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; padding:8px 10px; margin-bottom:8px; background:var(--accent-soft); border-radius:var(--radius-sm); font-size:0.84em;">
                <span>${n} fattur${n === 1 ? 'a' : 'e'} added by hand can be linked to ${n === 1 ? 'its payment' : 'their payments'} automatically.</span>
                <button class="btn btn-primary btn-sm" onclick="openAutoLink()">Link automatically</button></div>` : ''; })()}
            ${view === 'todo' && todo.some((g) => bulkPaymentsFor(g).length) ? `<div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
                <button class="btn btn-outline btn-sm" onclick="selectAllFattureBulk(true)">Select all</button>
                <button class="btn btn-outline btn-sm" onclick="selectAllFattureBulk(false)">Clear</button>
                <button class="btn btn-primary btn-sm" id="fattureBulkBtn" style="margin-left:auto;" ${fattureBulkSel.size ? '' : 'disabled'} onclick="openFattureBulk()">Make XML for selected (${fattureBulkSel.size})</button>
            </div>` : ''}
            <div style="max-height:420px; overflow-y:auto;">${body}</div>
        </div>`;
}

// Every fattura whose XML was made but isn't marked as uploaded (from the DB,
// so it shows on any device and after any reload).
function xmlNotUploadedCardHtml() {
    const list = fattureList.filter((f) => f.status === 'created').sort((a, b) => a.anno - b.anno || a.numero - b.numero);
    if (!list.length) return '';
    return `
        <div class="card" style="padding:14px 16px; margin-bottom:14px; border-color:#fbdca0; background:var(--warning-soft);">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:6px;">
                <div style="font-weight:700; font-size:0.92em;">XML made, not uploaded to AdE yet (${list.length})</div>
                ${list.length > 1 ? `<span style="display:flex; gap:6px; flex-wrap:wrap;">
                    <button class="btn btn-primary btn-sm" onclick="downloadAllXmlZip()">${iconLabel('download', `All ${list.length} XML (ZIP)`, 13)}</button>
                    <button class="btn btn-success btn-sm" onclick="markAllXmlUploaded()">${iconLabel('check-circle', 'All uploaded to AdE', 13)}</button>
                </span>` : ''}
            </div>
            ${list.map((f) => `
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:6px 0; border-top:1px solid #fbdca0; font-size:0.85em;">
                    <span><b>${fmtNumeroFattura(f)}</b> · ${escapeHtml(`${f.recipient_cognome}, ${f.recipient_nome}`)} · €${moneyIt(f.importo)} <span style="color:var(--ink-faint);">· ${escapeHtml(f.file_name || '')}</span></span>
                    <span style="display:flex; gap:6px;">
                        <button class="btn btn-outline btn-sm" onclick="downloadFatturaXml(${f.id})">${iconLabel('download', 'XML', 13)}</button>
                        <button class="btn btn-success btn-sm" onclick="xmlPendingRemove(${f.id}); setFatturaStatus(${f.id}, 'accepted', true)">${iconLabel('check-circle', 'Uploaded to AdE', 13)}</button>
                    </span>
                </div>`).join('')}
        </div>`;
}

// AdE (Fatture e Corrispettivi → Trasmissione) takes one .zip with many XML
// files: each one is still its own fattura with its own receipt.
// Before the ZIP: every file checked against its fattura (file name, number,
// date, progressivo, amount inside the XML) and against the year's register
// (no missing or double number, dates in number order). Any problem → no ZIP.
function xmlZipProblems(f) {
    const out = [];
    const date = String(f.data_fattura).slice(0, 10);
    const yy = String(f.anno).slice(-2);
    const expected = fatturaFileName(fatturaSettings, f);
    if (f.file_name !== expected) out.push(`file name should be ${expected}`);
    const doc = new DOMParser().parseFromString(f.xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) return out.concat('the XML file is broken');
    const tag = (n) => ((doc.getElementsByTagName(n)[0] || {}).textContent || '').trim();
    if (tag('Numero') !== fmtNumeroFattura(f)) out.push(`number inside the XML is ${tag('Numero') || 'missing'}`);
    if (tag('Data') !== date) out.push(`date inside the XML is ${tag('Data') || 'missing'}`);
    if (tag('ProgressivoInvio') !== fatturaProgressivo(f)) out.push(`ProgressivoInvio inside the XML is ${tag('ProgressivoInvio') || 'missing'}`);
    if (money2(tag('ImportoTotaleDocumento')) !== money2(f.importo)) out.push(`amount inside the XML is ${tag('ImportoTotaleDocumento') || 'missing'}`);
    const year = fattureList.filter((x) => x.anno === f.anno && x.id !== f.id && fatturaTipo(x) === fatturaTipo(f));
    if (year.some((x) => x.numero === f.numero)) out.push(`number ${f.numero}/${yy} is used twice`);
    const start = fatturaTipo(f) === 'TD01' && fatturaSettings && Number(fatturaSettings.start_year) === f.anno ? Number(fatturaSettings.start_number) || 1 : 1;
    const prev = year.find((x) => x.numero === f.numero - 1);
    const next = year.find((x) => x.numero === f.numero + 1);
    if (!prev && f.numero > start) out.push(`number ${f.numero - 1}/${yy} is missing`);
    if (prev && String(prev.data_fattura).slice(0, 10) > date) out.push(`dated before ${fmtNumeroFattura(prev)} (${dateIt(prev.data_fattura)})`);
    if (next && String(next.data_fattura).slice(0, 10) < date) out.push(`dated after ${fmtNumeroFattura(next)} (${dateIt(next.data_fattura)})`);
    return out;
}
function downloadAllXmlZip() {
    const list = fattureList.filter((f) => f.status === 'created' && f.xml).sort((a, b) => a.anno - b.anno || a.numero - b.numero);
    if (!list.length) return;
    const checks = list.map((f) => ({ f, problems: xmlZipProblems(f) }));
    const names = new Map();
    list.forEach((f) => names.set(f.file_name, (names.get(f.file_name) || 0) + 1));
    checks.forEach((c) => { if (names.get(c.f.file_name) > 1) c.problems.push('same file name as another fattura'); });
    const bad = checks.filter((c) => c.problems.length).length;
    const cell = 'padding:6px 6px; border-top:1px solid var(--border-soft); vertical-align:top;';
    taxModal(`ZIP: ${list.length} fatture`,
        `<p style="font-size:0.84em; margin-top:0;">${bad ? `<b style="color:var(--danger);">${bad} fattur${bad === 1 ? 'a has' : 'e have'} a problem: fix ${bad === 1 ? 'it' : 'them'} first, the ZIP can't be made.</b>`
            : `<b style="color:var(--success);">All ${list.length} checked ✓</b> Numbers in order, no number missing, dates in order, each XML matches its fattura and file name.`}</p>
        <div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:0.8em;">
            <tr style="text-align:left; color:var(--ink-faint);"><th style="padding:4px 6px;">No.</th><th style="padding:4px 6px;">Date</th><th style="padding:4px 6px;">Issued to</th><th style="padding:4px 6px; text-align:right;">€</th><th style="padding:4px 6px;">XML file</th><th style="padding:4px 6px;"></th></tr>
            ${checks.map(({ f, problems }) => `<tr>
                <td style="${cell} font-weight:700;">${fmtNumeroFattura(f)}</td>
                <td style="${cell} white-space:nowrap;">${dateIt(f.data_fattura)}</td>
                <td style="${cell}">${escapeHtml(`${f.recipient_cognome || ''}, ${f.recipient_nome || ''}`)}</td>
                <td style="${cell} text-align:right; white-space:nowrap;">${moneyIt(f.importo)}</td>
                <td style="${cell} font-family:monospace; word-break:break-all;">${escapeHtml(f.file_name || '—')}</td>
                <td style="${cell}">${problems.length ? `<span style="color:var(--danger); font-weight:600;">✗ ${escapeHtml(problems.join('; '))}</span>` : '<span style="color:var(--success); font-weight:700;">✓</span>'}</td>
            </tr>`).join('')}
        </table></div>`,
        `<div style="display:flex; gap:8px; margin-left:auto;"><button class="btn btn-outline" onclick="closeTaxModal2()">Cancel</button>
            <button class="btn btn-primary" ${bad ? 'disabled' : ''} onclick="closeTaxModal2(); saveAllXmlZip()">${iconLabel('download', 'Download ZIP', 14)}</button></div>`);
}
async function saveAllXmlZip() {
    const list = fattureList.filter((f) => f.status === 'created' && f.xml).sort((a, b) => a.anno - b.anno || a.numero - b.numero);
    if (!list.length || list.some((f) => xmlZipProblems(f).length)) return;
    if (typeof JSZip === 'undefined') { alert('ZIP not available: reload the page and try again.'); return; }
    const zip = new JSZip();
    list.forEach((f) => zip.file(f.file_name, f.xml));
    const blob = await zip.generateAsync({ type: 'blob' });
    const name = fatturaZipFileName(fatturaSettings);
    list.forEach((f) => xmlPendingAdd(f.id));
    const phone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (phone && typeof openFileSmart === 'function') { openFileSmart({ name, getBlob: async () => blob }); return; }
    downloadBlob(blob, name);
}
async function markAllXmlUploaded() {
    const list = fattureList.filter((f) => f.status === 'created').sort((a, b) => a.anno - b.anno || a.numero - b.numero);
    if (!list.length) return;
    if (!confirm(`Mark all ${list.length} fatture (${list.map(fmtNumeroFattura).join(', ')}) as uploaded to AdE?\n\nOnly if the ZIP was uploaded and AdE took it. If one comes back «Scartata», switch that one to Scartata from the fattura.`)) return;
    for (const f of list) {
        xmlPendingRemove(f.id);
        await setFatturaStatus(f.id, 'accepted', true);
    }
}

function renderFattureTab() {
    const panel = document.getElementById('fattureTabContent');
    if (!panel) return;
    if (fattureMissing) {
        panel.innerHTML = `<div class="placeholder-card">${icon('warning', 26)}<h3>Fatture not active yet</h3><div style="color:var(--ink-soft); font-size:0.88em;">Run student_details.sql, then fatture_xml.sql in Supabase, then refresh the page.</div></div>`;
        return;
    }
    const yearSel = document.getElementById('fattureYear');
    const currentYear = new Date().getFullYear();
    const years = [...new Set([currentYear, ...fattureList.map((f) => f.anno)])].sort((a, b) => b - a);
    const chosenYear = Number(yearSel?.value) || currentYear;
    const statusFilter = document.getElementById('fattureStatusFilter')?.value || 'all';
    const term = (document.getElementById('fattureSearch')?.value || '').toLowerCase();
    const ofYear = fattureList.filter((f) => f.anno === chosenYear);
    const shown = ofYear
        .filter((f) => statusFilter === 'all' || f.status === statusFilter)
        .filter((f) => {
            if (!term) return true;
            const s = f.student_id ? students.find((x) => x.id === f.student_id) : null;
            return [f.recipient_nome, f.recipient_cognome, f.recipient_cf, s?.name, fmtNumeroFattura(f)].join(' ').toLowerCase().includes(term);
        })
        .sort((a, b) => String(b.data_fattura).localeCompare(String(a.data_fattura)) || b.numero - a.numero);
    const total = ofYear.filter((f) => f.status !== 'rejected').reduce((sum, f) => sum + fatturaSign(f) * Number(f.importo || 0), 0);
    const count = (k) => ofYear.filter((f) => f.status === k).length;
    const settingsWarn = fatturaSettingsProblems(fatturaSettings).length
        ? `<div class="card" style="padding:12px 16px; margin-bottom:14px; border-color:#fbdca0; font-size:0.86em;">${icon('warning', 14)} Complete the <a href="#" onclick="openFatturaSettings(); return false;">fattura Settings</a> before creating the first fattura.</div>`
        : '';
    const legacy = legacyFattureToImport(null);
    const legacyHtml = legacy.length ? `
        <div class="card" style="padding:14px 16px; margin-bottom:14px; border-color:#fbdca0;">
            <div style="font-weight:700; font-size:0.92em; margin-bottom:4px;">To import from the old archive (${legacy.length})</div>
            <div style="font-size:0.82em; color:var(--ink-soft); margin-bottom:10px;">Fatture saved in the old Reports section. Open the PDF, check the data, type the amount and save: they go into the register.</div>
            ${legacy.map((x) => `
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:7px 0; border-top:1px solid var(--border-soft); font-size:0.86em;">
                    <span><strong>${escapeHtml(x.payment.taxFileNo || '—')}</strong> · ${x.payment.date ? dateIt(x.payment.date) : '—'} · ${escapeHtml(x.student ? x.student.name : 'Student #' + x.studentId)}</span>
                    <span style="display:flex; gap:6px;">
                        ${x.payment.pdfPath ? `<button class="btn btn-outline btn-sm" onclick="viewTaxPdf('${escapeHtml(x.payment.pdfPath).replace(/'/g, "\\'")}')">PDF</button>` : ''}
                        <button class="btn btn-primary btn-sm" onclick="openLegacyImport(${x.studentId}, '${escapeHtml(x.payment.id)}')">Import</button>
                        <button class="btn btn-danger btn-sm" title="Delete permanently" onclick="deleteLegacyFattura(${x.studentId}, '${escapeHtml(x.payment.id)}')">${icon('trash', 14)}</button>
                    </span>
                </div>`).join('')}
        </div>` : '';
    panel.innerHTML = `
        ${settingsWarn}
        ${xmlNotUploadedCardHtml()}
        ${fattureTodoCardHtml(chosenYear)}
        ${oldPaymentsCardHtml()}
        ${legacyHtml}
        <div class="card" style="padding:14px 16px; margin-bottom:14px; display:flex; gap:12px; flex-wrap:wrap; align-items:flex-end;">
            <div class="field" style="margin:0; min-width:110px;"><label>Year</label>
                <select id="fattureYear" onchange="renderFattureTab()">${years.map((y) => `<option value="${y}" ${y === chosenYear ? 'selected' : ''}>${y}</option>`).join('')}</select></div>
            <div class="field" style="margin:0; min-width:150px;"><label>Status</label>
                <select id="fattureStatusFilter" onchange="renderFattureTab()">
                    <option value="all">All</option>
                    ${Object.keys(FATTURA_STATUS).map((k) => `<option value="${k}" ${k === statusFilter ? 'selected' : ''}>${FATTURA_STATUS[k].label}</option>`).join('')}
                </select></div>
            <div class="field" style="margin:0; flex:1; min-width:180px;"><label>Search</label><input id="fattureSearch" value="${escapeHtml(term)}" placeholder="Name, CF, number…" oninput="renderFattureTab(); const el=document.getElementById('fattureSearch'); el.focus(); el.setSelectionRange(el.value.length, el.value.length);"></div>
        </div>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(120px, 1fr)); gap:10px; margin-bottom:14px;">
            <div class="stat-tile"><div class="label">Fatture ${chosenYear}</div><div class="value">${ofYear.length}</div></div>
            <div class="stat-tile"><div class="label">Total</div><div class="value">€${moneyIt(total)}</div></div>
            <div class="stat-tile"><div class="label">Accepted</div><div class="value" style="color:var(--success);">${count('accepted')}</div></div>
            <div class="stat-tile"><div class="label">Uploaded</div><div class="value" style="color:var(--warning);">${count('uploaded')}</div></div>
            <div class="stat-tile"><div class="label">To upload</div><div class="value">${count('created')}</div></div>
            <div class="stat-tile"><div class="label">Rejected</div><div class="value" style="color:var(--danger);">${count('rejected')}</div></div>
        </div>
        ${shown.length ? shown.map((f) => {
            const s = f.student_id ? students.find((x) => x.id === f.student_id) : null;
            const st = FATTURA_STATUS[f.status] || FATTURA_STATUS.created;
            return `
            <div class="student-row" style="cursor:pointer;" onclick="openFatturaView(${f.id})">
                <div style="min-width:64px; font-weight:800;">${fmtNumeroFattura(f)}${fatturaIsNc(f) ? '<div style="font-size:0.7em; font-weight:700; color:var(--danger);">NOTA DI CREDITO</div>' : ''}</div>
                <div class="student-info" style="flex:1 1 220px;">
                    <div>
                        <div style="font-weight:700;">${escapeHtml(`${f.recipient_cognome}, ${f.recipient_nome}`)}${f.recipient_type === 'parent' ? ' <span style="font-weight:400; color:var(--ink-faint); font-size:0.85em;">(parent)</span>' : ''}</div>
                        <div class="student-meta">${dateIt(f.data_fattura)} · ${escapeHtml(f.recipient_cf)}${s && f.recipient_type === 'parent' ? ' · student: ' + escapeHtml(studentLabel(s)) : ''}${f.source === 'manual' ? ' · added by hand' : ''}${fatturaMadeForOldPayment(f) ? ' · ' + fatturaOldRecordLabel(f) : ''}${fatturaIsNc(f) && fattureList.some((x) => x.id === f.collegata_id) ? ` · cancels ${escapeHtml(fmtNumeroFattura(fattureList.find((x) => x.id === f.collegata_id)))}` : ''}</div>
                    </div>
                </div>
                <div style="font-weight:800;${fatturaIsNc(f) ? ' color:var(--danger);' : ''}">${fatturaIsNc(f) ? '−' : ''}€${moneyIt(f.importo)}</div>
                <button type="button" class="btn btn-primary btn-sm" title="Open the PDF" onclick="event.stopPropagation(); openFatturaPdf(${f.id})">${iconLabel('file-text', 'PDF', 13)}</button>
                ${f.status === 'created' || f.status === 'uploaded'
                    ? `<button type="button" class="btn btn-success btn-sm" title="XML uploaded to AdE: mark Accepted" onclick="event.stopPropagation(); setFatturaStatus(${f.id}, 'accepted', true)">${iconLabel('check-circle', 'Uploaded to AdE', 13)}</button>`
                    : f.annullata_da ? `<span class="badge badge-neutral" title="Cancelled by a nota di credito">Cancelled · NC ${escapeHtml(fmtNumeroFattura(fatturaCancelledBy(f) || { numero: '?', anno: f.anno }))}</span>`
                    : `<span class="badge ${st.badge}" title="${escapeHtml(st.hint)}">${st.label}</span>`}
            </div>`;
        }).join('') : `<div class="placeholder-card">${icon('file-text', 24)}<h3>No fatture</h3></div>`}`;
}

function exportFattureCsv() {
    const chosenYear = Number(document.getElementById('fattureYear')?.value) || new Date().getFullYear();
    const rows = fattureList.filter((f) => f.anno === chosenYear).sort((a, b) => a.numero - b.numero);
    const q = (x) => `"${String(x ?? '').replace(/"/g, '""')}"`;
    const header = ['Number', 'Date', 'Last name', 'First name', 'Codice fiscale', 'Issued to', 'Student', 'Description', 'Amount', 'Status', 'Source'];
    const lines = rows.map((f) => {
        const s = f.student_id ? students.find((x) => x.id === f.student_id) : null;
        return [fmtNumeroFattura(f), dateIt(f.data_fattura), f.recipient_cognome, f.recipient_nome, f.recipient_cf,
            f.recipient_type === 'parent' ? 'Parent' : 'Student', s ? s.name : '', f.descrizione, moneyIt((fatturaIsNc(f) ? -1 : 1) * f.importo),
            ((FATTURA_STATUS[f.status] || {}).label || f.status) + (f.annullata_da ? ' (cancelled)' : ''), fatturaIsNc(f) ? 'Nota di credito' : f.source === 'manual' ? 'Added by hand' : 'App'].map(q).join(';');
    });
    const total = rows.filter((f) => f.status !== 'rejected').reduce((sum, f) => sum + fatturaSign(f) * Number(f.importo || 0), 0);
    lines.push(['', '', '', '', '', '', '', 'TOTAL', moneyIt(total), '', ''].map(q).join(';'));
    downloadBlob(new Blob(['﻿' + [header.map(q).join(';'), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' }), `fatture_${chosenYear}.csv`);
}

// ---------- student popup: that student's fatture ----------
function renderStudentFatture(s) {
    const label = document.getElementById('svmFattureLabel');
    const list = document.getElementById('svmFatture');
    if (!label || !list) return;
    if (fattureMissing) {
        label.innerHTML = iconLabel('file-text', 'Fatture', 13);
        list.innerHTML = `<div style="color:var(--warning); font-size:0.85em; margin-bottom:6px;">Fatture not active yet: run student_details.sql and fatture_xml.sql in Supabase, then refresh the page.</div>`;
        return;
    }
    const mine = fattureOfStudent(s.id).sort((a, b) => b.anno - a.anno || b.numero - a.numero);
    const legacy = legacyFattureToImport(s.id);
    label.innerHTML = iconLabel('file-text', 'Fatture', 13);
    const legacyRows = legacy.map((x) => `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:7px 0; border-bottom:1px solid var(--border-soft); font-size:0.85em;">
                <span><strong>${escapeHtml(x.payment.taxFileNo || '—')}</strong> · ${x.payment.date ? dateIt(x.payment.date) : '—'} <span style="color:var(--warning);">· to import</span></span>
                <span style="display:flex; gap:6px;">
                    ${x.payment.pdfPath ? `<button type="button" class="btn btn-outline btn-sm" onclick="viewTaxPdf('${escapeHtml(x.payment.pdfPath).replace(/'/g, "\\'")}')">PDF</button>` : ''}
                    <button type="button" class="btn btn-primary btn-sm" onclick="openLegacyImport(${s.id}, '${escapeHtml(x.payment.id)}')">Import</button>
                    <button type="button" class="btn btn-danger btn-sm" title="Delete permanently" onclick="deleteLegacyFattura(${s.id}, '${escapeHtml(x.payment.id)}')">${icon('trash', 14)}</button>
                </span>
            </div>`).join('');
    list.innerHTML = legacyRows + (mine.length
        ? mine.map((f) => {
            const st = FATTURA_STATUS[f.status] || FATTURA_STATUS.created;
            // Only when it adds something: several payments, or paid on another day.
            const covered = fatturaPayments(f);
            const paid = covered.length === 1 && String(covered[0].created_at).slice(0, 10) === String(f.data_fattura).slice(0, 10) ? [] : covered;
            return `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:7px 0; border-bottom:1px solid var(--border-soft); font-size:0.85em; cursor:pointer;" onclick="openFatturaView(${f.id})">
                <span><strong>${fmtNumeroFattura(f)}</strong>${fatturaIsNc(f) ? ' <span style="color:var(--danger);">nota di credito</span>' : ''} · ${dateIt(f.data_fattura)} · ${fatturaIsNc(f) ? '−' : ''}€${moneyIt(f.importo)}${paid.length
                    ? `<div style="font-size:0.85em; color:var(--ink-faint);">paid on ${escapeHtml(paid.map((x) => `${formatShortDate(x.created_at)} · €${String(moneyIt(x.amount)).replace(/,00$/, '')}`).join(' + '))}</div>` : ''}${fatturaOldRecordNote(f)}</span>
                <span style="display:flex; gap:6px; align-items:center;">
                    ${f.annullata_da ? '<span class="badge badge-neutral">Cancelled</span>' : `<span class="badge ${st.badge}">${st.label}</span>`}
                    <button type="button" class="btn btn-outline btn-sm" onclick="event.stopPropagation(); openFatturaPdf(${f.id})">PDF</button>
                </span>
            </div>`;
        }).join('')
        : (legacy.length ? '' : `<div style="color:var(--ink-faint); font-size:0.85em; margin-bottom:6px;">No fatture. Use «Fattura» on a payment below.</div>`));
}
// Small button for a recharge row in the student's ledger.
function fatturaLedgerButton(t) {
    // Shown even before fatture_xml.sql is run — pressing it then explains
    // what's missing, instead of the button silently not being there.
    if (t.type !== 'recharge' || !t.id) return '';
    const f = fatturaForTransaction(t.id);
    const lock = paymentLock(t);
    const label = f ? `${lock ? '🔒 ' : ''}${fmtNumeroFattura(f)} · ${(FATTURA_STATUS[f.status] || {}).label || ''}` : 'Fattura';
    const btn = `<button type="button" class="btn ${f ? 'btn-outline' : 'btn-primary'} btn-sm" style="height:24px; padding:0 8px; font-size:0.74em;"${lock ? ` title="${escapeHtml(lock.msg)}"` : ''} onclick="event.stopPropagation(); openFatturaFromTransaction(${t.id})">${escapeHtml(label)}</button>`;
    // Same PDF on every payment the fattura covers.
    return f ? `${btn}<button type="button" class="btn btn-outline btn-sm" style="height:24px; padding:0 8px; font-size:0.74em;" title="Fattura ${escapeHtml(fmtNumeroFattura(f))}" onclick="event.stopPropagation(); openFatturaPdf(${f.id})">PDF</button>` : btn;
}
