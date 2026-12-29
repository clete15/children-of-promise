'use strict';
/* ══════════════════════════════════════════════════════════════════════════
   Monitoring-visit export: the ZIP writer, the "lay it out like SharePoint"
   builder, and the naming rule a replaced evidence file takes.

   Lives in its own file (like pdf-form.js) rather than inside server.js so it can
   be loaded and tested on its own. buildMonitoringExport takes everything it needs
   from the server as an explicit `deps` object — the library root, the indexer,
   the SQL runner — so a test can hand it a mock library and a fake database.

   No dependencies: STORE-method ZIP, hand-rolled CRC32. See writeZip.
   ══════════════════════════════════════════════════════════════════════════ */
const fs = require('fs');
const path = require('path');

/* The item prefix our own uploads put on a filename: "CB2 [dcfs-license] - ",
   "PI5 - ", "Item8 [class-lists] - ", "Item 13 a) - ". Group 1 is the item, group 2
   the optional [type] tag. Anchored, so a word that merely contains "PI" never matches. */
const DOC_ITEM_PREFIX = /^\s*((?:CB|PI)\s*\d+(?:\.[A-Z](?:-[A-Z])?(?![A-Za-z]))?|Item\s*\d+(?:\s*[A-Za-z]\s*\))?)\s*(\[[a-z0-9-]+\])?\s*-\s+/i;

/* The name a replacement takes: the OLD file's item prefix + tag, then the NEW file's
   own name. See /api/doc-replace for why. If the old name had no prefix, or the new
   name already carries one, the new name is used as it is. Pure, so it is testable. */
function docReplacementName(oldName, newName) {
    const pre = String(oldName || '').match(DOC_ITEM_PREFIX);
    if (!pre) return newName;
    if (DOC_ITEM_PREFIX.test(String(newName || ''))) return newName;
    return pre[0].replace(/\s+$/, ' ') + newName;
}

/* ── ZIP writer ──────────────────────────────────────────────────────────────────
   Hand-rolled because this project takes no dependencies (see pdf-form.js). STORE
   method only — no compression. That is deliberate rather than lazy: the evidence is
   almost all PDF, JPEG, DOCX and XLSX, which are already compressed containers, so
   deflating them again costs CPU and saves next to nothing. It also keeps the writer
   small enough to trust.

   entries: [{ path: 'PICC/CB2.D - …/file.pdf', full: '<absolute path>' }
             | { path: 'README.txt', data: Buffer }
             | { path: 'PICC/CB1.A-D …/', dir: true }]          // empty folder
   Names are written UTF-8 with the language-encoding flag (bit 11) set, so folder
   names like "Teaching Stategies" and any accented child name survive in Windows
   Explorer. Each file is read and written one at a time, so memory is one file, not
   the whole export. Limits: classic ZIP (no ZIP64) — 65,535 entries and 4 GB, far
   beyond a monitoring visit. */
const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();
function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}
function dosDateTime(d) {
    const dt = d instanceof Date && !isNaN(d) ? d : new Date();
    const year = Math.max(1980, dt.getFullYear());
    return {
        time: ((dt.getHours() & 31) << 11) | ((dt.getMinutes() & 63) << 5) | ((dt.getSeconds() / 2) & 31),
        date: (((year - 1980) & 127) << 9) | (((dt.getMonth() + 1) & 15) << 5) | (dt.getDate() & 31)
    };
}
function writeZip(out, entries) {
    const central = [];
    let offset = 0;
    const emit = b => { out.write(b); offset += b.length; };
    for (const e of entries) {
        let data = Buffer.alloc(0), mtime = new Date();
        const isDir = !!e.dir;
        if (!isDir) {
            if (e.data) data = e.data;
            else {
                try { data = fs.readFileSync(e.full); mtime = fs.statSync(e.full).mtime; }
                catch (err) { console.error('[ZIP] skipped unreadable ' + e.full + ': ' + err.message); continue; }
            }
        }
        const name = Buffer.from(isDir ? e.path.replace(/\/?$/, '/') : e.path, 'utf8');
        const crc = isDir ? 0 : crc32(data);
        const { time, date } = dosDateTime(mtime);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);          // version needed
        local.writeUInt16LE(0x0800, 6);      // UTF-8 names
        local.writeUInt16LE(0, 8);           // STORE
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(date, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        const at = offset;
        emit(local); emit(name); if (data.length) emit(data);
        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);             // version made by
        cd.writeUInt16LE(20, 6);             // version needed
        cd.writeUInt16LE(0x0800, 8);
        cd.writeUInt16LE(0, 10);
        cd.writeUInt16LE(time, 12);
        cd.writeUInt16LE(date, 14);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(data.length, 20);
        cd.writeUInt32LE(data.length, 24);
        cd.writeUInt16LE(name.length, 28);
        cd.writeUInt16LE(0, 30);             // extra
        cd.writeUInt16LE(0, 32);             // comment
        cd.writeUInt16LE(0, 34);             // disk
        cd.writeUInt16LE(0, 36);             // internal attrs
        cd.writeUInt32LE(isDir ? 0x10 : 0, 38);   // external attrs: MS-DOS directory bit
        cd.writeUInt32LE(at, 42);
        central.push(Buffer.concat([cd, name]));
    }
    const cdStart = offset;
    central.forEach(b => emit(b));
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(offset - cdStart, 12);
    end.writeUInt32LE(cdStart, 16);
    end.writeUInt16LE(0, 20);
    out.write(end);
    out.end();
}

/* ── Monitoring export: lay the evidence out like the monitor's SharePoint ───────
   PI follows Internal/pi-monitoring-folders.js exactly — the folder tree transcribed
   from our own 2024 upload, quirks and owner initials included, so the zip can be
   dragged into SharePoint and land where the monitor expects. That file is the ONE
   place the structure lives; to change a folder name, change it there.

   Where each file goes:
     Program evidence (the library index, i.e. exactly what the compliance cards show):
       1. the PICC folder whose own item key matches the file's   (CB2.D → CB2.D …)
       2. else the PICC folder(s) for the same item number; if several, the first
          that is not a proposal                                   (CB2.B → CB2.D …)
       3. else _Unsorted/<key>/ — never silently dropped
     Per-child evidence (ChildFiles uploads + signed PDFs + weighted eligibility) for
       the program's ACTIVE children: into "Child or Family Files - M/<bucket>/" by
       its checklist field, per CHILD_OR_FAMILY_FILES. Weighted eligibility goes to
       the top-level PI5.A-G folder, which is where the 2024 upload had it.
   Our own "CB2 [dcfs-license] - " prefix is stripped inside a matched folder: the
   folder already says which item it is, and the tag is an internal marker.
   Every PICC folder is written even when empty, so the tree is complete.

   PFA has no transcribed SharePoint layout, so it is grouped one folder per checklist
   item ("Item 8", "Item 13.A") with per-child evidence under "Item 2 - Child Files".

   A failed database read FAILS the export (sql-reads.md): a zip quietly missing every
   child's paperwork would look complete and be uploaded as if it were. */
/* Card evidence-line codes (the "[code]" in a filed name) that go to one particular PICC
   folder rather than the item's first one. PI5's waiting list is sub-item I, so it belongs
   in "PI5.H-I Enrollment and Waiting List", not beside the weighted eligibility forms. */
const TAG_TO_FOLDER_KEY = { 'waitlist-weighted-scores': 'PI5.H-I' };

function buildMonitoringExport(deps, program, year) {
    const { findDocRoot, newestVisitFolder, indexYearFolder, resolveDocPath, runSQLRows,
            esc, childFileEnsureSQL, childSignatureEnsureSQL, docItemNumber } = deps;
    const DR = findDocRoot();
    if (!DR) return { status: 400, error: 'The document library is not reachable from the server.' };
    const programFolder = program === 'PFA' ? 'Preschool for All' : 'Birth to Three';
    const LIVING = { 'Preschool for All': 'PFA Monitoring Visit', 'Birth to Three': 'PI Monitoring Visit' };
    let visit = LIVING[programFolder];
    if (!fs.existsSync(path.join(DR, programFolder, visit))) visit = newestVisitFolder(DR, programFolder);
    if (!visit) return { status: 400, error: 'No monitoring visit folder found for ' + program + '.' };
    const idx = indexYearFolder(programFolder, visit);

    const entries = [];
    const used = {};                       // zip path -> true, to keep names unique
    const placed = [], unsorted = [], missing = [];
    const safeSeg = s => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+$/, '').trim() || '_';
    const uniq = (dir, name) => {
        const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
        let p = dir + '/' + name, n = 2;
        while (used[p.toLowerCase()]) p = dir + '/' + stem + ' (' + n++ + ')' + ext;
        used[p.toLowerCase()] = true;
        return p;
    };
    const addFile = (dir, full, name, from, bucket) => {
        if (!full || !fs.existsSync(full)) { missing.push(from); return; }
        const p = uniq(dir, safeSeg(name));
        entries.push({ path: p, full: full });
        (bucket || placed).push(from + '  ->  ' + p);
    };
    const stripOwn = name => String(name || '').replace(DOC_ITEM_PREFIX, '') || name;

    let top = '', tree = [], childRoot = '', childBuckets = [], fieldBucket = {}, referralExtraDir = '';
    if (program === 'PI') {
        const map = require('./pi-monitoring-folders.js');
        top = 'PICC';
        tree = map.topLevel.map(t => ({
            dir: top + '/' + safeSeg(t.folder),
            key: docItemNumber(t.folder),
            base: String(t.piccItem || '').split(/[./]/)[0],
            proposed: !!t.proposed,
            child: !!t.childContainer,
            field: t.field || ''
        }));
        const container = tree.find(t => t.child);
        childRoot = container ? container.dir : top + '/Child or Family Files';
        childBuckets = map.childOrFamilyFiles.map(c => ({ dir: childRoot + '/' + safeSeg(c.folder), field: c.field }));
        // Field -> bucket. First mapping wins; then the siblings the 2024 notes name.
        childBuckets.forEach(b => { if (b.field && !fieldBucket[b.field]) fieldBucket[b.field] = b.dir; });
        ['BegASE', 'EndASQ', 'EndASE'].forEach(f => { if (fieldBucket.BegASQ) fieldBucket[f] = fieldBucket.BegASQ; });
        ['FallReport', 'EndYearReport'].forEach(f => { if (fieldBucket.MidYearReport) fieldBucket[f] = fieldBucket.MidYearReport; });
        if (fieldBucket.BegASQ) fieldBucket.ScreeningResultsShared = fieldBucket.BegASQ;
        // Referral is mapped to two folders (PI7 B and PI10 I); the second is the copy target.
        const refDirs = childBuckets.filter(b => b.field === 'Referral').map(b => b.dir);
        referralExtraDir = refDirs.find(d => d !== fieldBucket.Referral) || '';
        const we = tree.find(t => t.field === 'WeightedEligibility');
        if (we) fieldBucket.WeightedEligibility = we.dir;
        // Every folder, even an empty one, so the tree matches SharePoint exactly.
        tree.forEach(t => entries.push({ path: t.dir + '/', dir: true }));
        childBuckets.forEach(b => entries.push({ path: b.dir + '/', dir: true }));
    } else {
        top = 'PFA';
        childRoot = top + '/Item 2 - Child Files';
    }

    // ── program evidence from the library index ──
    const pfaDir = key => {
        const m = String(key).match(/^Item(\d+)(\.[A-Z])?$/i);
        return m ? top + '/Item ' + m[1] + (m[2] || '') : null;
    };
    Object.keys(idx.items || {}).sort().forEach(key => {
        const entry = idx.items[key];
        let dir = null;
        if (program === 'PI') {
            const exact = tree.find(t => !t.child && t.key === key);
            const base = String(key).split('.')[0];
            const same = tree.filter(t => !t.child && t.base === base);
            const pick = exact || same.find(t => !t.proposed) || same[0];
            if (pick) dir = pick.dir;
        } else {
            dir = pfaDir(key);
        }
        (entry.files || []).forEach(f => {
            const full = resolveDocPath(f.rel);
            /* A card line whose evidence belongs to a specific sub-folder of an item that
               has several (PI5 has A-G and H-I). Saved as "PI5 [code] - …", so its key is
               the bare item and rule 2 would drop it into the first PI5 folder. */
            const tag = (String(f.name || '').match(/\[([a-z0-9-]+)\]/i) || [])[1];
            const toKey = program === 'PI' && tag ? TAG_TO_FOLDER_KEY[tag.toLowerCase()] : null;
            const forced = toKey ? tree.find(t => !t.child && t.key === toKey) : null;
            if (forced) addFile(forced.dir, full, stripOwn(f.name), f.rel);
            else if (dir) addFile(dir, full, stripOwn(f.name), f.rel);
            else addFile('_Unsorted/' + safeSeg(key), full, f.name, f.rel, unsorted);
        });
    });

    /* ── per-child evidence: the program's active children, PLUS anyone who transferred out
       during this school year ──
       A transfer sets Active='No', but the transfer is exactly when PI7's transition plan
       and referral are owed, and the PI7 card lists those children. Same year rule as the
       roster (transferInActiveYear in isbe.html): a transfer dated inside July 1 - June 30
       of the year, or undated. */
    const y0 = parseInt(String(year || '').slice(0, 4), 10);
    const inYear = y0
        ? `(ISNULL(TransferDate,'')='' OR TransferDate BETWEEN '${y0}-07-01' AND '${y0 + 1}-06-30')`
        : `ISNULL(TransferDate,'')=''`;
    const kids = runSQLRows(
        `SELECT Id, ISNULL(Last_Name,'') AS Last_Name, ISNULL(First_Name,'') AS First_Name,
                ISNULL(ProofOfIncomeFile,'') AS ProofOfIncomeFile,
                CASE WHEN Active IN ('Yes','YES') THEN 0 ELSE 1 END AS Transferred
         FROM rptMasterEnrollment
         WHERE PFA_PI_na=${esc(program)}
           AND (Active IN ('Yes','YES') OR (ISNULL(TransferredOut,0)=1 AND ${inYear}))`,
        `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='TransferredOut') ALTER TABLE rptMasterEnrollment ADD TransferredOut BIT NOT NULL DEFAULT 0;
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='TransferDate') ALTER TABLE rptMasterEnrollment ADD TransferDate NVARCHAR(20);
GO
`);
    if (!kids.ok) return { status: 500, error: 'Could not read the enrolled children: ' + kids.error };
    const transferredCount = kids.rows.filter(k => String(k.Transferred) === '1').length;
    const kidName = {};
    kids.rows.forEach(k => { kidName[String(k.Id)] = (k.Last_Name + ', ' + k.First_Name).replace(/^, |, $/g, '').trim(); });
    const ids = Object.keys(kidName).map(n => parseInt(n, 10)).filter(Boolean);
    let childCount = 0;
    if (ids.length) {
        const inList = ids.join(',');
        /* Uploaded scans. School-year evidence for THIS year, plus the lifetime records the
           roster also treats as all-year (scanned interview, initial ASQ/ASE) and the one
           weighted-eligibility form per child. Newest per (child, field, kind). Derived
           table, not a CTE: runSQLRows wraps this in a subquery (sql-reads.md). */
        const files = runSQLRows(
            `SELECT StudentId, FormField, Kind, FileName, RelPath FROM (
                SELECT StudentId, FormField, Kind, FileName, RelPath,
                       ROW_NUMBER() OVER (PARTITION BY StudentId, FormField, Kind
                                          ORDER BY UploadedAt DESC, Id DESC) AS rn
                FROM ChildFiles
                WHERE StudentId IN (${inList})
                  AND (SchoolYear=${esc(year)}
                       OR (FormField='ParentInterview' AND Kind IN ('interviewform','interviewpdf'))
                       OR (FormField='FamilyCenteredAssessment' AND Kind='initialasq')
                       OR (FormField='FamilyGoalPlan' AND Kind='initialase')
                       OR (FormField='WeightedEligibility' AND Kind='generated'))
             ) AS x WHERE rn=1`,
            childFileEnsureSQL());
        if (!files.ok) return { status: 500, error: 'Could not read the child file index: ' + files.error };
        // Signed forms (permission slips, scored screening summaries, …). The roles of
        // one form point at the same PDF, so take each path once.
        const sigs = runSQLRows(
            `SELECT DISTINCT StudentId, FormField, RelPath FROM ChildSignatures
             WHERE StudentId IN (${inList}) AND SchoolYear=${esc(year)} AND ISNULL(RelPath,'') <> ''`,
            childSignatureEnsureSQL());
        if (!sigs.ok) return { status: 500, error: 'Could not read the signed-form index: ' + sigs.error };

        const seen = {};
        const CHILD_DOC_FIELD = { incomeproof: 'ProofOfIncome', transitionplan: 'TransitionPlan' };
        const place = (sid, field, rel, name) => {
            if (!rel || seen[rel]) return;
            seen[rel] = true;
            const who = kidName[String(sid)] || ('Student ' + sid);
            let dir;
            if (program === 'PI') dir = fieldBucket[field] || (childRoot + '/_Other');
            else dir = childRoot + '/' + safeSeg(who);
            // Name the child in the file if it does not already, so a bucket of forty
            // permission slips is still readable.
            const base = name || path.basename(rel);
            const last = who.split(',')[0].trim();
            const nice = last && base.toLowerCase().indexOf(last.toLowerCase()) !== -1 ? base : who + ' - ' + base;
            addFile(dir, resolveDocPath(rel), nice, rel);
            /* A Referral is evidence for two items: PI7.B (referral system used) and PI10.I
               (children with a concern were referred). Both folders hold the same form, so the
               one file is copied into each. fieldBucket keeps only the first folder per field. */
            if (program === 'PI' && field === 'Referral' && referralExtraDir && referralExtraDir !== dir) {
                addFile(referralExtraDir, resolveDocPath(rel), nice, rel);
            }
            childCount++;
        };
        const hasIncome = {};
        /* An unsigned/portal interview's filed PDF ('interviewpdf') is the fallback: a signed
           scan or a signed copy (signature rows) for the same child is the better document,
           so the fallback is skipped when either exists. */
        const hasSignedInterview = {};
        files.rows.forEach(r => { if (r.FormField === 'ParentInterview' && r.Kind === 'interviewform') hasSignedInterview[String(r.StudentId)] = true; });
        sigs.rows.forEach(r => { if (r.FormField === 'ParentInterview') hasSignedInterview[String(r.StudentId)] = true; });
        files.rows.forEach(r => {
            if (r.FormField === 'ParentInterview' && r.Kind === 'interviewpdf' && hasSignedInterview[String(r.StudentId)]) return;
            const field = r.FormField === 'ChildDoc' ? (CHILD_DOC_FIELD[r.Kind] || '') : r.FormField;
            if (field === 'ProofOfIncome') hasIncome[String(r.StudentId)] = true;
            place(r.StudentId, field, r.RelPath, r.FileName);
        });
        sigs.rows.forEach(r => place(r.StudentId, r.FormField, r.RelPath, ''));

        /* Proof of income uploaded the older way (the roster's income upload) is not in the
           library: it sits in uploads/income beside the app, named on the enrollment row.
           The PI5 card counts it as on file, so the zip carries it too, for any child with
           no Child Files copy. Only a bare file name is accepted, so the path cannot leave
           that folder. */
        if (program === 'PI' && fieldBucket.ProofOfIncome) {
            const INCOME_DIR = path.join(__dirname, '..', 'uploads', 'income');
            kids.rows.forEach(k => {
                const fn = String(k.ProofOfIncomeFile || '').trim();
                if (!fn || hasIncome[String(k.Id)] || fn !== path.basename(fn)) return;
                const full = path.join(INCOME_DIR, fn);
                if (!fs.existsSync(full)) return;   // a Child Files name, already handled above
                const who = kidName[String(k.Id)] || ('Student ' + k.Id);
                addFile(fieldBucket.ProofOfIncome, full, who + ' - Proof of Income' + path.extname(fn), 'uploads/income/' + fn);
                childCount++;
            });
        }
    }

    // ── README manifest, first in the zip ──
    const stamp = new Date().toISOString().slice(0, 10);
    const lines = [
        (program === 'PI' ? 'PI monitoring evidence, laid out like the PICC SharePoint upload' : 'PFA monitoring evidence, one folder per checklist item'),
        'Generated ' + stamp + ' from "' + programFolder + '/' + visit + '", school year ' + year + '.',
        '',
        program === 'PI'
            ? 'Folder names are copied VERBATIM from our 2024 upload (pi-monitoring-folders.js), spelling quirks included, so the files land where the monitor expects. Confirm the structure at the Jan 4 2027 prep meeting; folders marked PROPOSED there are ours, not the monitor\'s.'
            : 'There is no transcribed SharePoint layout for PFA, so files are grouped by checklist item.',
        '',
        'Program files placed: ' + placed.length + (childCount ? ' (including ' + childCount + ' per-child files for ' + ids.length + ' children'
            + (transferredCount ? ', ' + transferredCount + ' of whom transferred out this year' : '') + ')' : ''),
        'Unsorted (no matching folder - check these by hand): ' + unsorted.length,
        'Listed in the system but missing on disk: ' + missing.length,
        '',
        'Per-child evidence covers the active children plus any child marked "transferred" during this school year (for their PI7 transition plan and referral). A child who simply withdrew without being marked transferred is not in here.',
        ''
    ];
    if (unsorted.length) lines.push('--- UNSORTED ---', ...unsorted, '');
    if (missing.length) lines.push('--- MISSING ON DISK ---', ...missing, '');
    lines.push('--- PLACED ---', ...placed);
    entries.unshift({ path: 'README.txt', data: Buffer.from(lines.join('\r\n'), 'utf8') });

    return {
        entries: entries,
        zipName: program + ' Monitoring Evidence ' + year + ' (' + stamp + ')',
        counts: { placed: placed.length, unsorted: unsorted.length, missing: missing.length }
    };
}

module.exports = {
    DOC_ITEM_PREFIX: DOC_ITEM_PREFIX,
    docReplacementName: docReplacementName,
    crc32: crc32,
    writeZip: writeZip,
    buildMonitoringExport: buildMonitoringExport
};
