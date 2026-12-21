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

/* ── What only a person can tell us ───────────────────────────────────────────────
   The spreadsheet asks for things our enrollment records do not hold: why a child left,
   notes such as a re-enrollment date, and the first day in PI when it differs from the
   center start date. Typing them into the downloaded file would lose them at the next
   download, so they are kept here, per child, and every download includes them. An exit
   date can also be entered here for a child who left before dates were recorded; it
   feeds the spreadsheet only and never touches the enrollment history.

   Every column is optional. A blank means "use what our records say". */
const NOTES_ENSURE = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='PiEnrollmentNotes')
    CREATE TABLE PiEnrollmentNotes (
        StudentId  INT NOT NULL PRIMARY KEY,
        FirstPiDay NVARCHAR(10) NULL,
        ExitDate   NVARCHAR(10) NULL,
        ExitReason NVARCHAR(200) NULL,
        Notes      NVARCHAR(1000) NULL,
        UpdatedAt  DATETIME DEFAULT GETDATE(),
        UpdatedBy  NVARCHAR(100) NULL
    );
GO
/* Added after the table first shipped: a parent/guardian name typed in by staff, for a child
   whose name is not in any of our records (or is wrong there). */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PiEnrollmentNotes' AND COLUMN_NAME='ParentName')
    ALTER TABLE PiEnrollmentNotes ADD ParentName NVARCHAR(200) NULL;
GO
`;

/* ── Gathering the children ──────────────────────────────────────────────────────── */
module.exports = function makePiEnrollmentSheet(deps) {
    const { runSQL, runSQLRows, esc, history, EH, parentInterviewEnsureSQL, PI_INTERVIEW_ORDER, templatePath } = deps;
    const fiscalYearStart = deps.fiscalYearStart || FISCAL_YEAR_START;
    const nameMatch = `LOWER(LTRIM(RTRIM(p.ChildName)))=LOWER(LTRIM(RTRIM(e.First_Name+' '+e.Last_Name)))`;
    const clean = s => String(s == null ? '' : s).trim();
    const full = c => (clean(c.First_Name) + ' ' + clean(c.Last_Name)).trim();
    const byRoomThenName = (a, b) => clean(a.Room).localeCompare(clean(b.Room))
        || clean(a.Last_Name).localeCompare(clean(b.Last_Name)) || clean(a.First_Name).localeCompare(clean(b.First_Name));
    const dateCell = (raw, warn) => {
        const iso = EH.parseLooseDate(raw);
        if (iso) return { date: iso };
        warn();                                         // missing or unreadable: flagged for a human
        return clean(raw);                              // keep whatever we hold, so it is visible
    };

    function readNotes() {
        const r = runSQLRows(
            `SELECT StudentId, ISNULL(FirstPiDay,'') AS FirstPiDay, ISNULL(ExitDate,'') AS ExitDate,
                    ISNULL(ExitReason,'') AS ExitReason, ISNULL(Notes,'') AS Notes, ISNULL(ParentName,'') AS ParentName
             FROM PiEnrollmentNotes`, NOTES_ENSURE);
        if (!r.ok) return { ok: false, error: r.error };
        const map = {};
        r.rows.forEach(x => { map[String(x.StudentId)] = x; });
        return { ok: true, map };
    }

    /* A child's parent/guardian name, from the first of these that has one:
         1. the Parent Interview staff completed (the newest interview WITH a name, not just
            the newest interview: a later blank one must not hide an earlier answer);
         2. the pre-enrollment application the family filled in. Matched by the stored link,
            then child name + birth date, then child name alone, then birth date + first
            name, then both names anywhere in the application's child name;
         3. the name on the child's permission slip (read apart from the rest, because that
            table may not exist yet and its absence must not stop the spreadsheet).
       Returns { name, source } per child; source says which, so a gap can be traced. */
    function parentNames(ids) {
        if (!ids.length) return { ok: true, map: {} };
        const idList = ids.map(n => parseInt(n, 10)).filter(n => n > 0).join(',');
        const firstLike = `LOWER(LTRIM(RTRIM(p.ChildName))) LIKE LOWER(LTRIM(RTRIM(e.First_Name))) + N'%'`;
        const bothLike = `LOWER(p.ChildName) LIKE N'%' + LOWER(LTRIM(RTRIM(e.First_Name))) + N'%' + LOWER(LTRIM(RTRIM(e.Last_Name))) + N'%'`;
        const r = runSQLRows(
            `SELECT e.Id, ISNULL(iv.ParentName,'') AS InterviewParent, ISNULL(pe.PFirst,'') AS PFirst, ISNULL(pe.PLast,'') AS PLast
             FROM rptMasterEnrollment e
             OUTER APPLY (
                 SELECT TOP 1 CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Name') END AS ParentName
                 FROM ParentInterviews pi
                 WHERE pi.StudentId = e.Id
                   AND NULLIF(LTRIM(RTRIM(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Name') END)), N'') IS NOT NULL
                 ORDER BY ${PI_INTERVIEW_ORDER}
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
                     UNION ALL
                     SELECT 4, p.Id, ISNULL(p.FirstName,''), ISNULL(p.LastName,'') FROM PreEnrollment p
                         WHERE ${firstLike} AND TRY_CONVERT(date,p.ChildBirthDate)=TRY_CONVERT(date,e.Birth_date)
                     UNION ALL
                     SELECT 5, p.Id, ISNULL(p.FirstName,''), ISNULL(p.LastName,'') FROM PreEnrollment p WHERE ${bothLike}
                 ) m
                 WHERE NULLIF(LTRIM(RTRIM(m.PFirst + N' ' + m.PLast)), N'') IS NOT NULL
                 ORDER BY m.pri, m.PId DESC
             ) pe
             WHERE e.Id IN (${idList})`, parentInterviewEnsureSQL() + 'GO\n');
        if (!r.ok) return { ok: false, error: r.error };
        const map = {};
        r.rows.forEach(x => {
            const app = (clean(x.PFirst) + ' ' + clean(x.PLast)).trim();
            map[String(x.Id)] = clean(x.InterviewParent) ? { name: clean(x.InterviewParent), source: 'the Parent Interview' }
                : app ? { name: app, source: 'the pre-enrollment application' } : { name: '', source: '' };
        });
        // The family record comes first: it is the parent's name staff maintain on the
        // Enrolled Students form. A failed read is an error, not a quietly shorter list.
        if (deps.family) {
            let fn;
            try { fn = deps.family.guardianNames(ids); }
            catch (e) { return { ok: false, error: e.message }; }
            Object.keys(fn).forEach(id => { if (fn[id]) map[id] = { name: fn[id], source: 'the family record' }; });
        }
        // Last resort, and optional: the name typed on the permission slip.
        const missing = ids.filter(id => !(map[String(id)] && map[String(id)].name));
        if (missing.length) {
            const s = runSQLRows(
                `SELECT s.StudentId, s.ParentName FROM (
                     SELECT StudentId, LTRIM(RTRIM(ParentName)) AS ParentName,
                            ROW_NUMBER() OVER (PARTITION BY StudentId ORDER BY ISNULL(UpdatedAt, CreatedAt) DESC, Id DESC) AS rn
                     FROM PermissionSlips
                     WHERE StudentId IN (${missing.map(n => parseInt(n, 10)).filter(n => n > 0).join(',') || 0})
                       AND NULLIF(LTRIM(RTRIM(ParentName)), N'') IS NOT NULL
                 ) s WHERE s.rn = 1`);
            if (s.ok) {
                s.rows.forEach(x => { if (clean(x.ParentName)) map[String(x.StudentId)] = { name: clean(x.ParentName), source: 'the permission slip' }; });
            } else {
                console.warn('[PI ENROLLMENT SHEET] permission slip names not read (skipped): ' + s.error);
            }
        }
        return { ok: true, map };
    }

    /* Children who may have left PI, each with the exit date and reason OUR RECORDS give
       (autoExit/autoReason, either may be blank). Two ways to leave: the child went
       inactive or transferred (their last day), or stayed but moved to another program,
       e.g. PI to PFA (the date the change took effect). Whether they fall in the fiscal
       year is decided afterwards, once a typed-in exit date has been considered. */
    function exitCandidates(activeIds) {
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
        const list = [];
        r.rows.forEach(c => {
            if (activeIds.has(String(c.Id))) return;        // back in PI, or still there
            let autoExit = '', autoReason = '';
            if (clean(c.PiLeftEff)) {
                autoExit = c.PiLeftEff;
                autoReason = 'Moved from PI to ' + (clean(c.PiLeftTo) || 'another program');
            } else if (clean(c.TransferredOut) === '1' && EH.isIsoDate(clean(c.TransferDate).slice(0, 10))) {
                autoExit = clean(c.TransferDate).slice(0, 10);   // the last day, as entered
            } else if (clean(c.LeftEff)) {
                autoExit = EH.addDays(c.LeftEff, -1);            // history stores the day AFTER the last day
            }
            list.push({ c, autoExit, autoReason });
        });
        return { ok: true, list };
    }

    /* Everything both the download and the details screen are built from, for a given
       Prep Meeting date: who is enrolled, who exited this fiscal year, who left with no
       date at all, their parents, and what staff have typed in. A failed read anywhere is
       an error, never a shorter list. */
    function collect(asOf) {
        asOf = asOf || EH.localToday();
        if (!EH.isIsoDate(asOf)) return { status: 400, error: 'Give the date as YYYY-MM-DD.' };
        const roster = history.rosterAsOf(asOf);
        if (!roster.ok) return { status: 500, error: 'Could not read who was enrolled: ' + roster.error };
        const kids = roster.rows.filter(c => clean(c.Program).toUpperCase() === 'PI').sort(byRoomThenName);
        const activeIds = new Set(kids.map(c => String(c.Id)));

        const notes = readNotes();
        if (!notes.ok) return { status: 500, error: 'Could not read the saved spreadsheet details: ' + notes.error };
        const cands = exitCandidates(activeIds);
        if (!cands.ok) return { status: 500, error: 'Could not read who exited: ' + cands.error };

        const exited = [], undated = [];
        cands.list.forEach(({ c, autoExit, autoReason }) => {
            const n = notes.map[String(c.Id)] || {};
            const typed = EH.isIsoDate(clean(n.ExitDate)) ? clean(n.ExitDate) : '';
            const exit = typed || autoExit;                 // what staff entered wins
            if (!exit) { undated.push(c); return; }
            if (exit >= fiscalYearStart && exit <= asOf) {
                exited.push({ c, exit, autoExit, autoReason, reason: clean(n.ExitReason) || autoReason });
            }                                               // else left before this fiscal year
        });
        exited.sort((a, b) => a.exit.localeCompare(b.exit) || clean(a.c.Last_Name).localeCompare(clean(b.c.Last_Name)));

        const parents = parentNames(kids.map(c => c.Id).concat(exited.map(x => x.c.Id)));
        if (!parents.ok) return { status: 500, error: 'Could not read the parent names: ' + parents.error };
        return { asOf, kids, exited, undated, parents: parents.map, notes: notes.map };
    }

    /* The filled workbook for a Prep Meeting date (default today). */
    function generate(asOf) {
        if (!fs.existsSync(templatePath)) {
            return { status: 500, error: 'The monitors\u2019 spreadsheet template is not on the server (' + TEMPLATE_FILE
                + '). It should be in the Internal/templates folder; deploy the latest code.' };
        }
        const d = collect(asOf);
        if (d.error) return d;
        const note = c => d.notes[String(c.Id)] || {};
        // A name typed on the Spreadsheet details screen wins over anything in our records.
        const parentOf = c => clean(note(c).ParentName) || (d.parents[String(c.Id)] || {}).name || '';
        const noParent = [], noDob = [], noStart = [], noReason = [];
        // A first day typed in by staff wins over the center start date.
        const firstDay = (c, tag) => EH.isIsoDate(clean(note(c).FirstPiDay))
            ? { date: clean(note(c).FirstPiDay) }
            : dateCell(c.Start_Date, () => noStart.push(full(c) + tag));

        const active = d.kids.map(c => {
            if (!parentOf(c)) noParent.push(full(c));
            return [clean(c.Room), parentOf(c), full(c),
                dateCell(c.Birth_date, () => noDob.push(full(c))), firstDay(c, ''), clean(note(c).Notes)];
        });
        const exited = d.exited.map(({ c, exit, reason }) => {
            if (!parentOf(c)) noParent.push(full(c) + ' (exited)');
            if (!reason) noReason.push(full(c));
            return [parentOf(c), full(c), dateCell(c.Birth_date, () => noDob.push(full(c) + ' (exited)')),
                firstDay(c, ' (exited)'), { date: exit }, reason, clean(note(c).Notes)];
        });

        const warnings = [];
        const where = ' Add it under \u201CSpreadsheet details\u201D and download again.';
        if (noParent.length) warnings.push('No parent/guardian name found for: ' + noParent.join(', ') + '. Left blank.' + where);
        if (noDob.length) warnings.push('Date of birth missing or not a readable date for: ' + noDob.join(', ') + '.');
        if (noStart.length) warnings.push('No start date on file for: ' + noStart.join(', ') + '.' + where);
        if (d.undated.length) {
            warnings.push(d.undated.length + ' inactive PI child' + (d.undated.length === 1 ? ' has' : 'ren have')
                + ' no leaving date on file, so ' + (d.undated.length === 1 ? 'is' : 'are') + ' not on the Exited tab: '
                + d.undated.map(full).join(', ') + '. If any left on or after 7/1/26, enter the exit date under \u201CSpreadsheet details\u201D and download again.');
        }
        if (noReason.length) warnings.push('No exit reason recorded for: ' + noReason.join(', ') + '.' + where);

        let buffer;
        try { buffer = buildWorkbook(templatePath, active, exited); }
        catch (e) { return { status: 500, error: 'Could not fill in the spreadsheet: ' + e.message }; }
        return { buffer, activeCount: active.length, exitedCount: exited.length, warnings, asOf: d.asOf };
    }

    /* One row per child for the "Spreadsheet details" screen: what the spreadsheet will
       use from our records (default*), and what staff have typed over it. */
    function review(asOf) {
        const d = collect(asOf);
        if (d.error) return d;
        const row = (status, c, extra) => {
            const n = d.notes[String(c.Id)] || {};
            return Object.assign({
                id: c.Id, name: full(c), room: clean(c.Room), status,
                defaultFirstDay: EH.parseLooseDate(c.Start_Date) || clean(c.Start_Date),
                firstPiDay: clean(n.FirstPiDay), exitDate: clean(n.ExitDate), exitReason: clean(n.ExitReason),
                notes: clean(n.Notes), defaultExit: '', defaultReason: '',
                parentName: clean(n.ParentName),
                defaultParent: (d.parents[String(c.Id)] || {}).name || '',
                parentSource: (d.parents[String(c.Id)] || {}).source || ''
            }, extra || {});
        };
        const rows = []
            .concat(d.kids.map(c => row('Enrolled', c)))
            .concat(d.exited.map(x => row('Exited', x.c, { defaultExit: x.autoExit, defaultReason: x.autoReason })))
            .concat(d.undated.map(c => row('Exited \u2013 no date on file', c)));
        return { rows, asOf: d.asOf };
    }

    /* Save one child's details. All four blank removes the row. Returns { ok } or { status, error }. */
    function saveNote(body, by) {
        const id = parseInt(body && body.studentId, 10);
        if (!(id > 0)) return { status: 400, error: 'Which child?' };
        const first = clean(body.firstPiDay), exit = clean(body.exitDate);
        if (first && !EH.isIsoDate(first)) return { status: 400, error: 'The first day in PI must be a date (YYYY-MM-DD).' };
        if (exit && !EH.isIsoDate(exit)) return { status: 400, error: 'The exit date must be a date (YYYY-MM-DD).' };
        const reason = clean(body.exitReason).slice(0, 200), notes = clean(body.notes).slice(0, 1000);
        const parent = clean(body.parentName).slice(0, 200);
        const who = String(by || 'unknown').slice(0, 100);
        const sql = NOTES_ENSURE + ((first || exit || reason || notes || parent)
            ? `IF EXISTS (SELECT 1 FROM PiEnrollmentNotes WHERE StudentId=${id})
    UPDATE PiEnrollmentNotes SET ParentName=${esc(parent)},FirstPiDay=${esc(first)},ExitDate=${esc(exit)},ExitReason=${esc(reason)},Notes=${esc(notes)},
        UpdatedAt=GETDATE(),UpdatedBy=${esc(who)} WHERE StudentId=${id}
ELSE
    INSERT INTO PiEnrollmentNotes (StudentId,ParentName,FirstPiDay,ExitDate,ExitReason,Notes,UpdatedBy)
    VALUES (${id},${esc(parent)},${esc(first)},${esc(exit)},${esc(reason)},${esc(notes)},${esc(who)})`
            : `DELETE FROM PiEnrollmentNotes WHERE StudentId=${id}`);
        const r = runSQL(sql);
        if (!r.ok) return { status: 500, error: r.error };
        // runSQL reports a failed statement as ok with sqlError set; do not call that saved.
        if (r.sqlError) return { status: 500, error: 'The database refused this change: ' + r.sqlError };
        return { ok: true };
    }

    /* The first day in PI that staff typed on the Spreadsheet details screen, per child:
       { studentId: 'YYYY-MM-DD' }. Child Files shows the same enrolled date the
       spreadsheet prints (typed first day, else the centre start date), so it reads it
       from here rather than keeping its own copy of the rule's inputs. */
    function firstDays() {
        const n = readNotes();
        if (!n.ok) return n;
        const map = {};
        Object.keys(n.map).forEach(id => {
            const d = clean(n.map[id].FirstPiDay);
            if (EH.isIsoDate(d)) map[id] = d;
        });
        return { ok: true, map };
    }

    return { generate, review, saveNote, firstDays };
};
module.exports.buildWorkbook = buildWorkbook;
module.exports.readZip = readZip;
module.exports.TEMPLATE_FILE = TEMPLATE_FILE;
module.exports.FISCAL_YEAR_START = FISCAL_YEAR_START;
