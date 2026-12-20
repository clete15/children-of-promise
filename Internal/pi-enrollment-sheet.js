/* The monitors' "Enrollment Spreadsheet for CB-FCCH", filled in from our own records.

   Vander Weele Group (the IDEC PI monitors) send each program a macro-enabled workbook
   before the preparation meeting and ask for it back, filled, through SharePoint (they
   cannot take files with child information by email). It has two tabs we fill:

     1. Active   every PI child enrolled as of the Prep Meeting date
     2. Exited   every PI child who exited on or after 7/1 of the fiscal year

   plus a very-hidden "Assessor Use Only" sheet and a VBA project that are theirs, not ours.
   Those are copied through byte for byte. Only the two data sheets (and, where a date
   lands in a cell formatted as General, its style) are changed, by editing the XML in
   place. Round-tripping the file through a spreadsheet library would rewrite the hidden
   sheet's formulas and the macro project, and the assessors' own workbook is not ours to
   alter.

   The blank template lives in Internal/templates/ (committed, so a deploy ships it).
   The next year's file is a different template: add it beside this one and point
   TEMPLATE_FILE at it, along with FISCAL_YEAR_START.

   Dependency-free like the rest of the project: a small zip reader here, and the zip
   writer from monitoring-export.js. */
'use strict';

const fs = require('fs');
const zlib = require('zlib');
const { writeZip } = require('./monitoring-export.js');

const TEMPLATE_FILE = 'FY27 Enrollment Spreadsheet for CB-FCCH.xlsm';
const FISCAL_YEAR_START = '2026-07-01';      // FY27 starts 7/1/26: the Exited tab's cut-off
const SHEET_ACTIVE = '1. Active';
const SHEET_EXITED = '2. Exited';

/* ── zip reader ───────────────────────────────────────────────────────────────────
   Sizes come from the central directory, not the local headers: files written with a
   data descriptor carry zeros in the local header. */
function readZip(buf) {
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('The spreadsheet template is not a valid workbook (no zip directory).');
    const count = buf.readUInt16LE(eocd + 10);
    let p = buf.readUInt32LE(eocd + 16);
    const entries = [];
    for (let n = 0; n < count; n++) {
        if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('The spreadsheet template has a damaged zip directory.');
        const method = buf.readUInt16LE(p + 10);
        const compSize = buf.readUInt32LE(p + 20);
        const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
        const local = buf.readUInt32LE(p + 42);
        const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
        p += 46 + nameLen + extraLen + commentLen;
        if (name.endsWith('/')) { entries.push({ name, dir: true }); continue; }
        const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const raw = buf.subarray(dataAt, dataAt + compSize);
        let data;
        if (method === 0) data = Buffer.from(raw);
        else if (method === 8) data = zlib.inflateRawSync(raw);
        else throw new Error('The spreadsheet template uses an unsupported zip method (' + method + ').');
        entries.push({ name, data });
    }
    return entries;
}

function zipToBuffer(entries) {
    const chunks = [];
    writeZip({ write: b => chunks.push(Buffer.from(b)), end() {} },
        entries.map(e => e.dir ? { path: e.name, dir: true } : { path: e.name, data: e.data }));
    return Buffer.concat(chunks);
}

/* ── small XML helpers ───────────────────────────────────────────────────────────── */
const xmlEsc = s => String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const colNum = L => L.split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
// Excel's day number for an ISO date (1900 system): 1899-12-30 is day 0.
function excelSerial(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
}

/* Cell styles. A date must land in a date-formatted cell or Excel shows 46012. Most of
   the template's date columns are already formatted; a few cells in the Exited tab are
   General, so a date-formatted copy of that cell's own style (same border and font) is
   added and used instead. */
function openStyles(xml) {
    const m = xml.match(/<cellXfs count="(\d+)">([\s\S]*?)<\/cellXfs>/);
    if (!m) throw new Error('The spreadsheet template has no cell styles.');
    const items = m[2].match(/<xf [^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g) || [];
    const asDate = {};
    const isDate = i => { const f = (items[i] || '').match(/numFmtId="(\d+)"/); return !!f && /^(14|15|16|17|22)$/.test(f[1]); };
    return {
        dateStyle(i) {
            if (i == null || !items[i]) i = 0;
            if (isDate(i)) return i;
            if (asDate[i] == null) {
                let x = items[i].replace(/numFmtId="\d+"/, 'numFmtId="14"');
                if (!/applyNumberFormat=/.test(x)) x = x.replace('numFmtId="14"', 'numFmtId="14" applyNumberFormat="1"');
                items.push(x);
                asDate[i] = items.length - 1;
            }
            return asDate[i];
        },
        write() {
            return xml.replace(m[0], '<cellXfs count="' + items.length + '">' + items.join('') + '</cellXfs>');
        },
        changed() { return Object.keys(asDate).length > 0; }
    };
}

/* Write `rows` into a worksheet starting at spec.first, one array per row, one value per
   column in spec.cols. A value is a string (text), { date: 'YYYY-MM-DD' }, or null/'' to
   leave the cell as the template has it. The template's rows are pre-styled and blank, so
   the formatting, borders and the monitors' column widths all stay. Rows past the end of
   the template's block are added, styled like its last row. */
function fillSheet(xml, spec, rows, styles) {
    const a = xml.indexOf('<sheetData>'), b = xml.indexOf('</sheetData>');
    if (a < 0 || b < 0) throw new Error('A worksheet in the template has no data block.');
    const head = xml.slice(0, a + 11), body = xml.slice(a + 11, b), tail = xml.slice(b);
    const rowRe = /<row r="(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g;
    const list = [];
    let m;
    while ((m = rowRe.exec(body))) list.push({ n: +m[1], xml: m[0] });
    const byN = new Map(list.map(r => [r.n, r]));

    const parseRow = rx => {
        const open = (rx.match(/^<row [^>]*?(?=\/?>)/) || [''])[0].replace(/\s+spans="[^"]*"/, '') + '>';
        const cells = [];
        const cre = /<c r="([A-Z]+)(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g;
        let c;
        while ((c = cre.exec(rx))) cells.push({ col: c[1], xml: c[0] });
        return { open, cells };
    };
    const styleOf = c => { const s = c && c.xml.match(/ s="(\d+)"/); return s ? +s[1] : null; };

    // The style each column has on the template's last data row, for rows we have to add.
    const lastTemplate = list.filter(r => r.n >= spec.first).slice(-1)[0];
    const lastCells = lastTemplate ? parseRow(lastTemplate.xml).cells : [];
    let maxRow = list.length ? list[list.length - 1].n : 0;

    rows.forEach((vals, i) => {
        const n = spec.first + i;
        let row = byN.get(n);
        let parsed;
        if (row) parsed = parseRow(row.xml);
        else {
            parsed = { open: '<row r="' + n + '">', cells: [] };
            row = { n, xml: '' };
            byN.set(n, row);
        }
        spec.cols.forEach((L, k) => {
            const v = vals[k];
            if (v == null || v === '') return;
            let at = parsed.cells.findIndex(c => c.col === L);
            const existing = at >= 0 ? parsed.cells[at] : null;
            const baseStyle = styleOf(existing) != null ? styleOf(existing) : styleOf(lastCells.find(c => c.col === L));
            let cell;
            if (v && typeof v === 'object' && v.date) {
                const st = styles.dateStyle(baseStyle);
                cell = '<c r="' + L + n + '" s="' + st + '"><v>' + excelSerial(v.date) + '</v></c>';
            } else {
                cell = '<c r="' + L + n + '"' + (baseStyle != null ? ' s="' + baseStyle + '"' : '')
                    + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>';
            }
            if (existing) parsed.cells[at] = { col: L, xml: cell };
            else parsed.cells.push({ col: L, xml: cell });
        });
        parsed.cells.sort((x, y) => colNum(x.col) - colNum(y.col));
        // A new row copies the last data row's formatting for the columns we did not write.
        if (!/<c /.test(row.xml)) {
            lastCells.forEach(lc => {
                if (!parsed.cells.some(c => c.col === lc.col)) {
                    parsed.cells.push({ col: lc.col, xml: '<c r="' + lc.col + n + '"' + (styleOf(lc) != null ? ' s="' + styleOf(lc) + '"' : '') + '/>' });
                }
            });
            parsed.cells.sort((x, y) => colNum(x.col) - colNum(y.col));
        }
        row.xml = parsed.open + parsed.cells.map(c => c.xml).join('') + '</row>';
        if (n > maxRow) maxRow = n;
    });

    const newBody = Array.from(byN.values()).sort((x, y) => x.n - y.n).map(r => r.xml).join('');
    let out = head + newBody + tail;
    out = out.replace(/<dimension ref="A1:([A-Z]+)(\d+)"\/>/, (all, c, r) => (maxRow > +r ? '<dimension ref="A1:' + c + maxRow + '"/>' : all));
    return out;
}

/* Which part holds the sheet with this name, read from the workbook itself rather than
   assumed, so a differently-ordered template fails loudly instead of filling the wrong tab. */
function sheetPart(entries, name) {
    const get = n => { const e = entries.find(x => x.name === n); return e ? e.data.toString('utf8') : ''; };
    const wb = get('xl/workbook.xml'), rels = get('xl/_rels/workbook.xml.rels');
    const tag = (wb.match(/<sheet [^>]*>/g) || []).find(t => t.indexOf('name="' + name + '"') !== -1);
    const rid = tag && (tag.match(/r:id="([^"]+)"/) || [])[1];
    const rel = rid && (rels.match(/<Relationship [^>]*>/g) || []).find(t => t.indexOf('Id="' + rid + '"') !== -1);
    const target = rel && (rel.match(/Target="([^"]+)"/) || [])[1];
    if (!target) throw new Error('This does not look like the FY27 CB-FCCH enrollment spreadsheet: no "' + name + '" tab.');
    return 'xl/' + target.replace(/^\/?(xl\/)?/, '');
}

/* active: [[classroom, parent, child, {date}|text, {date}|text, notes], ...]
   exited: [[parent, child, dob, enrolled, exited, reason, notes], ...]
   Returns the filled workbook as a Buffer. */
function buildWorkbook(templatePath, active, exited) {
    const entries = readZip(fs.readFileSync(templatePath));
    const find = n => { const e = entries.find(x => x.name === n); if (!e) throw new Error('The template is missing ' + n + '.'); return e; };
    const stylesEntry = find('xl/styles.xml');
    const styles = openStyles(stylesEntry.data.toString('utf8'));
    const aPart = find(sheetPart(entries, SHEET_ACTIVE)), xPart = find(sheetPart(entries, SHEET_EXITED));
    aPart.data = Buffer.from(fillSheet(aPart.data.toString('utf8'), { first: 4, cols: ['A', 'B', 'C', 'D', 'E', 'F'] }, active, styles), 'utf8');
    xPart.data = Buffer.from(fillSheet(xPart.data.toString('utf8'), { first: 4, cols: ['A', 'B', 'C', 'D', 'E', 'F', 'G'] }, exited, styles), 'utf8');
    if (styles.changed()) stylesEntry.data = Buffer.from(styles.write(), 'utf8');
    return zipToBuffer(entries);
}

/* ── Gathering the children ──────────────────────────────────────────────────────── */
module.exports = function makePiEnrollmentSheet(deps) {
    const { runSQLRows, history, EH, parentInterviewEnsureSQL, PI_INTERVIEW_ORDER, templatePath } = deps;
    const fiscalYearStart = deps.fiscalYearStart || FISCAL_YEAR_START;
    const nameMatch = `LOWER(LTRIM(RTRIM(p.ChildName)))=LOWER(LTRIM(RTRIM(e.First_Name+' '+e.Last_Name)))`;
    const clean = s => String(s == null ? '' : s).trim();
    const full = c => (clean(c.First_Name) + ' ' + clean(c.Last_Name)).trim();
    const dateCell = (raw, warn) => {
        const iso = EH.parseLooseDate(raw);
        if (iso) return { date: iso };
        if (clean(raw)) { warn(); return clean(raw); }   // keep what we hold; flagged for a human
        warn();
        return '';
    };

    function parentNames(ids) {
        if (!ids.length) return { ok: true, map: {} };
        const idList = ids.map(n => parseInt(n, 10)).filter(n => n > 0).join(',');
        const r = runSQLRows(
            `SELECT e.Id, ISNULL(iv.ParentName,'') AS InterviewParent, ISNULL(pe.PFirst,'') AS PFirst, ISNULL(pe.PLast,'') AS PLast
             FROM rptMasterEnrollment e
             OUTER APPLY (
                 SELECT TOP 1 CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Name') END AS ParentName
                 FROM ParentInterviews pi WHERE pi.StudentId = e.Id ORDER BY ${PI_INTERVIEW_ORDER}
             ) iv
             OUTER APPLY (
                 SELECT TOP 1 m.PFirst, m.PLast FROM (
                     SELECT 1 AS pri, p.Id AS PId, ISNULL(p.FirstName,'') AS PFirst, ISNULL(p.LastName,'') AS PLast
                         FROM PreEnrollment p WHERE p.Id = e.PreEnrollmentId
                     UNION ALL
                     SELECT 2, p.Id, ISNULL(p.FirstName,''), ISNULL(p.LastName,'') FROM PreEnrollment p
                         WHERE ${nameMatch} AND TRY_CONVERT(date,p.ChildBirthDate)=TRY_CONVERT(date,e.Birth_date)
                     UNION ALL
                     SELECT 3, p.Id, ISNULL(p.FirstName,''), ISNULL(p.LastName,'') FROM PreEnrollment p WHERE ${nameMatch}
                 ) m ORDER BY m.pri, m.PId DESC
             ) pe
             WHERE e.Id IN (${idList})`, parentInterviewEnsureSQL() + 'GO\n');
        if (!r.ok) return { ok: false, error: r.error };
        const map = {};
        r.rows.forEach(x => {
            // The name staff confirmed in the Parent Interview first, then the application's.
            map[String(x.Id)] = clean(x.InterviewParent) || (clean(x.PFirst) + ' ' + clean(x.PLast)).trim();
        });
        return { ok: true, map };
    }

    /* PI children who left on or after the fiscal year's start. Two ways to leave PI:
       the child went inactive or transferred (their last day), or they stayed but moved
       to another program, e.g. PI to PFA (the date the change took effect). A child
       with no recorded leaving date cannot be placed in the year, so they are named in
       the warnings rather than guessed at. */
    function exitedChildren(asOf, activeIds) {
        const e = history.ensure();
        if (!e.ok) return { ok: false, error: 'History is not available yet: ' + e.error };
        const r = runSQLRows(
            `SELECT e.Id, ISNULL(e.First_Name,'') AS First_Name, ISNULL(e.Last_Name,'') AS Last_Name,
                    ISNULL(e.Birth_date,'') AS Birth_date, ISNULL(e.Start_Date,'') AS Start_Date,
                    ISNULL(CAST(e.Active AS NVARCHAR(10)),'') AS Active, ISNULL(CAST(e.TransferredOut AS NVARCHAR(5)),'0') AS TransferredOut,
                    ISNULL(e.TransferDate,'') AS TransferDate, ISNULL(e.PFA_PI_na,'') AS Program,
                    ISNULL(CONVERT(NVARCHAR(10), (SELECT MAX(h.EffectiveDate) FROM dbo.EnrollmentHistory h
                        WHERE h.StudentId = e.Id AND h.Field = N'Active' AND h.NewValue = N'No' AND h.EffectiveDate > '1900-01-01'), 23), '') AS LeftEff,
                    ISNULL(CONVERT(NVARCHAR(10), pl.EffectiveDate, 23), '') AS PiLeftEff, ISNULL(pl.NewValue,'') AS PiLeftTo
             FROM dbo.rptMasterEnrollment e
             OUTER APPLY (
                 SELECT TOP 1 h.EffectiveDate, h.NewValue FROM dbo.EnrollmentHistory h
                 WHERE h.StudentId = e.Id AND h.Field = N'PFA_PI_na' AND h.OldValue = N'PI' AND h.NewValue <> N'PI'
                   AND h.EffectiveDate > '1900-01-01'
                 ORDER BY h.EffectiveDate DESC, h.Id DESC
             ) pl
             WHERE (UPPER(LTRIM(RTRIM(ISNULL(e.PFA_PI_na,'')))) = N'PI'
                    AND UPPER(LTRIM(RTRIM(ISNULL(CAST(e.Active AS NVARCHAR(10)),'')))) <> N'YES')
                OR pl.EffectiveDate IS NOT NULL`);
        if (!r.ok) return { ok: false, error: r.error };
        const out = [], undated = [];
        r.rows.forEach(c => {
            if (activeIds.has(String(c.Id))) return;        // back in PI, or still there
            let exit = null, reason = '';
            if (clean(c.PiLeftEff)) {
                exit = c.PiLeftEff;
                reason = 'Moved from PI to ' + (clean(c.PiLeftTo) || 'another program');
            } else if (clean(c.TransferredOut) === '1' && EH.isIsoDate(clean(c.TransferDate).slice(0, 10))) {
                exit = clean(c.TransferDate).slice(0, 10);   // the last day, as entered
            } else if (clean(c.LeftEff)) {
                exit = EH.addDays(c.LeftEff, -1);            // history stores the day AFTER the last day
            }
            if (!exit) { undated.push(c); return; }
            if (exit >= fiscalYearStart && exit <= asOf) out.push({ c, exit, reason });
        });
        return { ok: true, list: out, undated };
    }

    /* Everything the workbook needs for a given Prep Meeting date. */
    function generate(asOf) {
        asOf = asOf || EH.localToday();
        if (!EH.isIsoDate(asOf)) return { status: 400, error: 'Give the date as YYYY-MM-DD.' };
        if (!fs.existsSync(templatePath)) {
            return { status: 500, error: 'The monitors\u2019 spreadsheet template is not on the server (' + TEMPLATE_FILE
                + '). It should be in the Internal/templates folder; deploy the latest code.' };
        }
        const roster = history.rosterAsOf(asOf);
        if (!roster.ok) return { status: 500, error: 'Could not read who was enrolled: ' + roster.error };
        const kids = roster.rows.filter(c => clean(c.Program).toUpperCase() === 'PI');
        const activeIds = new Set(kids.map(c => String(c.Id)));

        const ex = exitedChildren(asOf, activeIds);
        if (!ex.ok) return { status: 500, error: 'Could not read who exited: ' + ex.error };

        const allIds = kids.map(c => c.Id).concat(ex.list.map(x => x.c.Id));
        const parents = parentNames(allIds);
        if (!parents.ok) return { status: 500, error: 'Could not read the parent names: ' + parents.error };

        const warnings = [];
        const noParent = [], noDob = [], noStart = [];
        const parentOf = c => parents.map[String(c.Id)] || '';

        kids.sort((a, b) => clean(a.Room).localeCompare(clean(b.Room)) || clean(a.Last_Name).localeCompare(clean(b.Last_Name))
            || clean(a.First_Name).localeCompare(clean(b.First_Name)));
        const active = kids.map(c => {
            if (!parentOf(c)) noParent.push(full(c));
            return [
                clean(c.Room),
                parentOf(c),
                full(c),
                dateCell(c.Birth_date, () => noDob.push(full(c))),
                dateCell(c.Start_Date, () => noStart.push(full(c))),
                ''
            ];
        });

        ex.list.sort((a, b) => a.exit.localeCompare(b.exit) || clean(a.c.Last_Name).localeCompare(clean(b.c.Last_Name)));
        const exited = ex.list.map(({ c, exit, reason }) => {
            if (!parentOf(c)) noParent.push(full(c) + ' (exited)');
            return [
                parentOf(c),
                full(c),
                dateCell(c.Birth_date, () => noDob.push(full(c) + ' (exited)')),
                dateCell(c.Start_Date, () => noStart.push(full(c) + ' (exited)')),
                { date: exit },
                reason,
                ''
            ];
        });

        if (noParent.length) warnings.push('No parent/guardian name on file for: ' + noParent.join(', ') + '. Left blank.');
        if (noDob.length) warnings.push('Date of birth missing or not a readable date for: ' + noDob.join(', ') + '.');
        if (noStart.length) warnings.push('No start date on file for: ' + noStart.join(', ') + '. Left blank.');
        if (ex.undated.length) {
            warnings.push(ex.undated.length + ' inactive PI child' + (ex.undated.length === 1 ? ' has' : 'ren have')
                + ' no leaving date on file, so ' + (ex.undated.length === 1 ? 'is' : 'are') + ' not on the Exited tab: '
                + ex.undated.map(full).join(', ') + '. If any left on or after 7/1/26, record the last day attended and download again.');
        }
        if (exited.some(r => !r[5])) {
            warnings.push('The Exited tab\u2019s "Reason" is blank where we have no recorded reason. Fill those in before you upload.');
        }

        let buffer;
        try { buffer = buildWorkbook(templatePath, active, exited); }
        catch (e) { return { status: 500, error: 'Could not fill in the spreadsheet: ' + e.message }; }
        return { buffer, activeCount: active.length, exitedCount: exited.length, warnings, asOf };
    }

    return { generate };
};
module.exports.buildWorkbook = buildWorkbook;
module.exports.readZip = readZip;
module.exports.TEMPLATE_FILE = TEMPLATE_FILE;
module.exports.FISCAL_YEAR_START = FISCAL_YEAR_START;
