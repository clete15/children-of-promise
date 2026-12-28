/* ══════════════════════════════════════════════════════════════════════════
   Per-child form state, shared by the roster, the compliance panel and the
   staff portal.

   THE PROBLEM THIS SOLVES

   A checklist tick and a completed form were two separate facts. ISBETracking
   holds one bit per child per column; saving a form sets that bit. But nothing
   keeps them together afterwards:

     - a box can be ticked with no form behind it, by hand, in a second
     - deleting or never finishing a form leaves the tick set
     - the compliance roll-up counted ticks, so "18 of 18 files complete" could
       be true of a drawer with nothing in it

   That is the exact failure a monitoring visit is looking for, and the roster
   was reporting it as done.

   So state here has three values, not two:

     'form'      a record exists  -> the file would survive a review
     'tick-only' ticked by hand, nothing behind it -> shown differently, on purpose
     'none'      neither

   Nothing auto-unticks. A tick someone set deliberately is data, not noise, and
   quietly clearing it would lose whatever they knew that the system does not.
   It is shown as what it is instead.

   WHY A SEPARATE FILE

   Three pages need the same answers and none of them should own them. The
   roster asks per cell, the compliance panel asks per item, the staff portal
   asks per classroom. Keeping it here means one fetch, one meaning, and no
   page-to-page copies to drift apart.

   Everything below is either a plain data store or a pure function, so the
   counting logic can be tested without a browser.
   ══════════════════════════════════════════════════════════════════════════ */

(function () {
    'use strict';
    if (window.ChildForms) return;

    // Checklist fields a form can actually exist behind. Anything not in here is
    // a manual tick with no document to check, and must not be reported as
    // evidence on file. Mirrors the sources in /api/child-forms.
    var BACKED_FIELDS = [
        'ParentInterview', 'PermissionSlip',
        'BegASQ', 'BegASE', 'EndASQ', 'EndASE',
        // The three report cards. See REPORT_CARDS below — the field names are the two
        // historical ones plus FallReport, and they do not match the term names.
        'FallReport', 'MidYearReport', 'EndYearReport',
        'WeightedEligibility', 'ScreeningResultsShared',
        'ExitInterview',
        'FamilyCenteredAssessment', 'FamilyGoalPlan', 'TransitionPlan', 'Referral'
    ];

    /* The four screening columns. For a PI child a column is complete only when the
       parent-completed ASQ/ASE questionnaire is uploaded, the form is scored (filed as
       the summary PDF), AND that summary is signed by both the parent and the staff
       member — see the PI branch in state(). For a non-PI child the questionnaire
       upload is optional and the scored summary alone completes it.
       One upload (the ASQ/ASE) plus the signed scored summary; there is no separate
       "test sheets" artefact.

       Note this questionnaire is the parent-filled ASQ-3 / ASQ:SE-2 sheet. It is NOT
       the Parent Interview Form, which is a separate once-per-child enrollment
       document (PI5.K/L/M) with no bearing on any screening. */
    var SCREENING_FIELDS = ['BegASQ', 'BegASE', 'EndASQ', 'EndASE'];

    /* ── The three report cards ───────────────────────────────────────────────
       Fall, Winter and Spring, each completed by uploading the signed report card.

       ⚠ The FIELD NAMES DO NOT MATCH THE TERMS, on purpose. The program ran two
       report cards (mid-year and end-year) before moving to three, and those two
       columns hold real ticks and real uploaded files in ChildFiles/ISBETracking.
       Renaming them would orphan every one of those, so the two existing fields keep
       their names and are relabelled to the terms they always actually were:

           Fall    -> FallReport      (new; the ensure block adds the column)
           Winter  -> MidYearReport   (mid-year WAS the winter card)
           Spring  -> EndYearReport   (end-year WAS the spring card)

       Read the term off `term`/`label`, never off `field`. Anything user-facing goes
       through this table so no page invents its own name again.

       Due dates are fixed calendar days within the school year. Fall falls in the
       FIRST calendar year of a 'YYYY-YYYY' school year; Winter and Spring in the
       second. Change a date here and every roster, card and tooltip follows. */
    var REPORT_CARDS = [
        { field: 'FallReport',    term: 'Fall',   label: 'Fall Report Card',   month: 10, day: 30, half: 'start' },
        { field: 'MidYearReport', term: 'Winter', label: 'Winter Report Card', month: 2,  day: 5,  half: 'end' },
        { field: 'EndYearReport', term: 'Spring', label: 'Spring Report Card', month: 5,  day: 31, half: 'end' }
    ];
    // A report-card column is complete on an uploaded scan alone.
    var REPORT_FIELDS = REPORT_CARDS.map(function (c) { return c.field; });

    var MONTH_ABBR = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    function pad2(n) { return (n < 10 ? '0' : '') + n; }
    function todayISO() {
        var d = new Date();
        return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    }

    /* The due date for one report card in a given school year, or null if the field is
       not a report card or the year is not 'YYYY-YYYY'. Never guesses a year. */
    function reportCardDue(field, schoolYear) {
        var spec = null;
        for (var i = 0; i < REPORT_CARDS.length; i++) {
            if (REPORT_CARDS[i].field === field) { spec = REPORT_CARDS[i]; break; }
        }
        var m = /^(\d{4})-(\d{4})$/.exec(String(schoolYear || ''));
        if (!spec || !m) return null;
        var yr = parseInt(spec.half === 'start' ? m[1] : m[2], 10);
        var due = yr + '-' + pad2(spec.month) + '-' + pad2(spec.day);
        var days = Math.round(
            (new Date(due + 'T00:00:00') - new Date(todayISO() + 'T00:00:00')) / 86400000);
        return {
            field: spec.field, term: spec.term, label: spec.label,
            due: due,
            dueText: MONTH_ABBR[spec.month - 1] + ' ' + spec.day + ', ' + yr,
            days: days,
            // 'due-soon' at three weeks out: long enough to write a report card.
            state: days < 0 ? 'overdue' : (days <= 21 ? 'due-soon' : 'upcoming')
        };
    }
    /* ── Report cards a child is too new for (N/A) ─────────────────────────────
       Program rule (Dec 2026): a child must have been enrolled a full 30 days before a
       report card's due date to receive that report card. A child who started later is
       N/A — not applicable — for that term: shown as N/A, never as missing or overdue,
       and not counted in the "x of n left" strips. An uploaded report card still counts
       as on file if one exists anyway.

       A child with no start date on record is treated as applicable (the strict reading),
       so a missing date never quietly excuses a report card. */
    var REPORT_MIN_DAYS = 30;
    var startDates = {};     // { studentId: 'YYYY-MM-DD' }
    function setStartDates(list) {
        (list || []).forEach(function (s) {
            if (s && s.Id != null) startDates[String(s.Id)] = String(s.Start_Date || '').slice(0, 10);
        });
    }
    function localDay(iso) {
        var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
        return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
    }
    // True when a child who started on `startDate` should receive this report card.
    function reportCardApplies(field, schoolYear, startDate) {
        var d = reportCardDue(field, schoolYear);
        var start = localDay(startDate);
        if (!d || !start) return true;
        var cutoff = localDay(d.due);
        cutoff.setDate(cutoff.getDate() - REPORT_MIN_DAYS);
        return start <= cutoff;
    }
    // True when this report card is N/A for this child (year defaults to the loaded one).
    function reportNA(studentId, field, schoolYear) {
        if (!isReport(field)) return false;
        return !reportCardApplies(field, schoolYear || loadedYear, startDates[String(studentId)]);
    }

    // All three, in term order, for the due-date strips above the roster and the cards.
    function reportCardDues(schoolYear) {
        return REPORT_CARDS
            .map(function (c) { return reportCardDue(c.field, schoolYear); })
            .filter(Boolean);
    }

    /* The kinds a screening's uploaded ASQ/ASE can be filed under, newest naming first.
       'questionnaire' is what the current single upload slot writes. 'testsheet' is the
       RETIRED second slot: screenings used to take two uploads and needed both to go
       green, and that slot was removed on 12 Oct 2026. Every PDF already filed under
       the old kind is still a parent's completed ASQ/ASE sitting in the child's folder,
       so it must keep counting — otherwise a column that was green goes amber and asks
       a teacher to upload a document they already uploaded, which is exactly what
       happened. Look under both names; never make somebody re-do filed work because an
       internal label changed. */
    var SCREENING_UPLOAD_KINDS = ['questionnaire', 'testsheet'];

    /* The screening's uploaded ASQ/ASE under whichever kind it was filed as, or null. */
    function screeningUpload(studentId, field) {
        for (var i = 0; i < SCREENING_UPLOAD_KINDS.length; i++) {
            var f = fileFor(studentId, field, SCREENING_UPLOAD_KINDS[i]);
            if (f && (f.relPath || f.name)) return f;
        }
        return null;
    }

    var forms = {};          // { studentId: { Field: { on, date } } }  in-app forms
    var files = {};          // { studentId: { Field: { Kind: { relPath, name, date } } } }  uploads
    var loadedYear = null;
    var loadState = 'idle';  // idle | loading | ready | failed
    /* Tracked separately from loadState, which covers the FORMS index only. A page can
       read forms fine and still have lost the file index, which is what happened. */
    var filesState = 'idle'; // idle | loading | ready | failed

    function isBacked(field) {
        return BACKED_FIELDS.indexOf(field) !== -1;
    }
    function isScreening(field) { return SCREENING_FIELDS.indexOf(field) !== -1; }
    function isReport(field) { return REPORT_FIELDS.indexOf(field) !== -1; }

    /* Reads the year's form records. The caller supplies its own fetch wrapper so
       this file carries no opinion about authentication. Failure is recorded, not
       thrown: a roster that cannot reach this endpoint should still render its
       ticks rather than showing nothing at all. */
    function load(year, fetcher) {
        loadState = 'loading';
        return fetcher('/api/child-forms?year=' + encodeURIComponent(year))
            .then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
            })
            .then(function (d) {
                forms = (d && d.forms) || {};
                loadedYear = (d && d.year) || year;
                loadState = 'ready';
                return forms;
            })
            .catch(function (e) {
                forms = {};
                loadedYear = year;
                loadState = 'failed';
                // Swallowed deliberately; state() reports 'unknown' from here on.
                return null;
            });
    }

    /* Records a form that has just been saved, so the cell turns from "ticked by
       hand" to "form on file" on the spot. The save handlers already update the
       tick locally for the same reason; without this the box would go green only
       after a reload, which reads as the save not having worked. */
    function mark(studentId, field, date) {
        var id = String(studentId);
        if (!forms[id]) forms[id] = {};
        forms[id][field] = { on: true, date: date || '' };
    }

    function hasForm(studentId, field) {
        var rec = forms[String(studentId)];
        return !!(rec && rec[field] && rec[field].on);
    }

    function formDate(studentId, field) {
        var rec = forms[String(studentId)];
        return (rec && rec[field] && rec[field].date) || '';
    }

    /* Uploaded scans (parent questionnaires, report cards), keyed the same way as
       forms. Loaded from /api/child-files. Failure is again swallowed: an upload
       index that will not load should not blank the roster. */
    function loadFiles(year, fetcher) {
        filesState = 'loading';
        return fetcher('/api/child-files?year=' + encodeURIComponent(year))
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(function (d) {
                /* A server-reported error is NOT an empty file index. This endpoint spent
                   eleven days answering 200 with {files:[]} because of a SQL syntax error
                   it could not see, and this function recorded that as "no child has any
                   upload" — so every PI screening asked teachers to re-upload documents
                   that were sitting on disk the whole time. Treat it as a failed read. */
                if (d && d.error) throw new Error(d.error);
                files = {};
                (d && d.files || []).forEach(function (f) {
                    var id = String(f.StudentId);
                    if (!files[id]) files[id] = {};
                    if (!files[id][f.FormField]) files[id][f.FormField] = {};
                    files[id][f.FormField][f.Kind] = {
                        relPath: f.RelPath, name: f.FileName, date: f.UploadedAt || ''
                    };
                });
                filesState = 'ready';
                return files;
            })
            .catch(function (e) {
                files = {};
                filesState = 'failed';
                /* Loud on the console, because the visible symptom of this failing is a
                   screening that looks unfinished rather than an error anybody can see. */
                console.error('[ChildForms] could not read the uploaded-file index; '
                    + 'uploads will read as missing until this is fixed:', e && e.message);
                return null;
            });
    }

    // Records an upload that just happened, so the cell updates without a reload.
    function markFile(studentId, field, kind, relPath, name) {
        var id = String(studentId);
        if (!files[id]) files[id] = {};
        if (!files[id][field]) files[id][field] = {};
        files[id][field][kind] = { relPath: relPath || '', name: name || '',
            date: new Date().toISOString().slice(0, 10) };
    }

    function fileFor(studentId, field, kind) {
        var rec = files[String(studentId)];
        return (rec && rec[field] && rec[field][kind]) || null;
    }
    function hasFile(studentId, field, kind) {
        return !!fileFor(studentId, field, kind);
    }

    /* Captured signatures, keyed studentId -> field -> role ('parent'|'staff').
       Loaded from /api/child-signatures (same year as forms/files). The screening
       completion rule requires BOTH roles signed, so state() reads these. Failure is
       swallowed like the others: a signature index that will not load must not blank
       the roster — state() falls back to not-signed, which reads as not-yet-done
       rather than falsely complete. */
    var sigs = {};   // { studentId: { Field: { role: true } } }
    function loadSignatures(year, fetcher) {
        return fetcher('/api/child-signatures?year=' + encodeURIComponent(year))
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(function (d) {
                sigs = {};
                (d && d.signatures || []).forEach(function (s) {
                    var id = String(s.StudentId);
                    if (!sigs[id]) sigs[id] = {};
                    if (!sigs[id][s.FormField]) sigs[id][s.FormField] = {};
                    sigs[id][s.FormField][String(s.Role || '').toLowerCase()] = true;
                });
                return sigs;
            })
            .catch(function () { sigs = {}; return null; });
    }
    // Records a signature that just happened, so a cell updates without a reload.
    function markSignature(studentId, field, role) {
        var id = String(studentId);
        if (!sigs[id]) sigs[id] = {};
        if (!sigs[id][field]) sigs[id][field] = {};
        sigs[id][field][String(role || '').toLowerCase()] = true;
    }
    function hasSignature(studentId, field, role) {
        var rec = sigs[String(studentId)];
        return !!(rec && rec[field] && rec[field][String(role || '').toLowerCase()]);
    }
    // Removes a signature from the local store, so a cell drops back out of 'form'
    // the instant a signature is explicitly cleared — without waiting for a reload.
    function unmarkSignature(studentId, field, role) {
        var rec = sigs[String(studentId)];
        if (rec && rec[field]) delete rec[field][String(role || '').toLowerCase()];
    }

    /* The one question every view asks. `ticked` is the ISBETracking bit the
       caller already holds, passed in rather than fetched again here.

       'unknown' when the form index could not be read: showing a tick as
       unbacked because the network failed would be a lie in the other
       direction.

       Two columns are special:
         - A screening (ASQ/ASE). Who may SCORE it and what must be FILED are two
           different questions, and this comment used to run them together.
             Scoring: the TEACHER administers and scores it. A teacher-scored summary
             is compliant for PICC/monitoring — PI10 requires the screening on file,
             parent permission and results shared, and does not require the parent to
             be the screener.
             Filing: the parent-completed questionnaire upload is REQUIRED for a PI
             child (program policy) and OPTIONAL for everyone else. So a PI screening
             is 'form' only with all four parts — questionnaire upload, entered scores,
             parent signature, staff signature — while a PFA/non-PI screening is 'form'
             on the scored summary (or an uploaded questionnaire) alone.
           Some-but-not-all of the four on a PI child is 'partial'; nothing but a tick
           is 'tick-only'.
         - A report card is 'form' when its scan is uploaded, else tick-only/none.

       isPI — whether this child is in the Prevention Initiative. Only PI children need
       a real backing form for a "backed" field: PI files are the ones a monitor opens
       (electronic files uploaded through the portal), so a bare tick on a PI child is
       'tick-only' (not done). For everyone else — PFA (monitors review the physical
       folder, not the app) and the 2s/3s and other non-PI rooms — the app checklist is
       just a working tick, so a checked box counts as done. A real filed form still
       reads as 'form' for any child when one exists. isPI defaults to true so any
       caller that does not pass it keeps the strict (safe) behavior. */
    function state(studentId, field, ticked, isPI) {
        if (isPI === undefined) isPI = true;
        if (!isBacked(field)) return ticked ? 'tick' : 'none';
        // A report card the child is too new for (see reportNA): N/A unless one was uploaded.
        if (isReport(field) && reportNA(studentId, field) && !hasFile(studentId, field, 'report')) return 'na';
        // A signed/scanned Parent Interview is the authoritative once-per-child
        // evidence. Recognize it even if the electronic-form index failed to load.
        if (field === 'ParentInterview' && hasFile(studentId, field, 'interviewform')) return 'form';
        if (loadState !== 'ready') return ticked ? 'unknown' : 'none';

        if (field === 'ParentInterview') {
            /* Green means evidence: a scan (handled above) or an electronic interview the
               parent signed. A saved row with no signature is a DRAFT. Pre-enrollment
               answers are pre-filled into the form, so a Save pressed before the family
               signs leaves a half-filled, unsigned interview that must not read as done.
               Draft or bare tick on a PI child is 'partial'/'tick-only' (not done); a
               non-PI child keeps the working-tick rule. */
            if (hasForm(studentId, 'ParentInterviewSigned')) return 'form';
            if (hasForm(studentId, field)) return 'partial';
            return ticked ? (isPI ? 'tick-only' : 'tick') : 'none';
        }

        if (isScreening(field)) {
            var scored = hasForm(studentId, field);           // scores filed as the signed summary PDF
            // The uploaded ASQ/ASE, under either the current or the retired kind.
            var quest = !!screeningUpload(studentId, field);
            var parentSig = hasSignature(studentId, field, 'parent');
            var staffSig = hasSignature(studentId, field, 'staff');

            /* PI rule (program policy, confirmed with the director): a screening column
               is COMPLETE (green) only when all three are true —
                 1. the ASQ/ASE questionnaire is uploaded,
                 2. the form is scored, filed as the summary PDF (hasForm), and
                 3. that summary is signed by BOTH the parent and the staff member.
               The uploaded ASQ/ASE is the only upload; it IS the questionnaire, and the
               signed scored form IS the summary — there is no separate "test sheets"
               artefact any more. Anything with some-but-not-all of the three is 'partial'
               (yellow): real progress, not yet a file a monitor would pass. */
            if (isPI) {
                if (quest && scored && parentSig && staffSig) return 'form';
                if (quest || scored || parentSig || staffSig) return 'partial';
                return ticked ? 'tick-only' : 'none';
            }

            /* PFA / non-PI rooms keep the streamlined rule: the scored summary (or an
               uploaded questionnaire) completes it, and a bare tick counts as done since
               a monitor reviews the physical folder, not the app, for these children. */
            if (scored || quest) return 'form';
            return ticked ? 'tick' : 'none';
        }
        if (field === 'WeightedEligibility') {
            /* Weighted eligibility is one enrollment document per child, not a form the
               family repeats every school year. The roster seeds this file entry from
               the unscoped generated-document map after load, so PI5 rollups recognize
               the same PDF that its green pill opens. */
            if (hasFile(studentId, field, 'generated')) return 'form';
            return ticked ? 'tick-only' : 'none';
        }
        if (field === 'FamilyCenteredAssessment' || field === 'FamilyGoalPlan') {
            /* These are the child's explicitly identified initial-ever assessments.
               Never infer them from BegASQ/BegASE, which describe the selected school
               year and may be a later administration for an established child. */
            var initialKind = field === 'FamilyCenteredAssessment' ? 'initialasq' : 'initialase';
            if (hasFile(studentId, field, initialKind)) return 'form';
            return ticked ? 'tick-only' : 'none';
        }
        if (isReport(field)) {
            if (hasFile(studentId, field, 'report')) return 'form';
            return ticked ? (isPI ? 'tick-only' : 'tick') : 'none';
        }
        if (hasForm(studentId, field)) return 'form';
        return ticked ? (isPI ? 'tick-only' : 'tick') : 'none';
    }

    // Done for checklist purposes: a form on file, or a tick where there is no
    // form to have. A tick-only on a backed field (PI children only) is NOT done.
    function isDone(studentId, field, ticked, isPI) {
        var s = state(studentId, field, ticked, isPI);
        return s === 'form' || s === 'tick' || s === 'unknown' || s === 'na';
    }

    /* Which instrument a screening column is about: 'ASQ' (ASQ-3) or 'ASE' (ASQ:SE-2).

       One place, because every label that names the tool has to agree with the column
       it is sitting on, and they kept not agreeing. The screening MODAL is shared by
       the ASQ and the ASE — same markup, same handlers, only the field differs — so any
       hardcoded "ASQ" in it is wrong half the time it opens. That is how the ASE
       screening came to have a heading reading "Upload the ASQ", a button reading
       "Upload ASQ" and a status line reading "No ASQ uploaded yet", while the roster
       chip beside it correctly said ASE. Name the tool from the field, never from the
       markup. */
    function screeningTool(field) {
        return (field === 'BegASQ' || field === 'EndASQ') ? 'ASQ' : 'ASE';
    }

    /* What a screening column already has and what it still needs, as two lists of
       plain phrases ready to drop into a sentence.

       It reads the SAME four facts the screening branch of state() uses to pick a
       pill's colour, so a tooltip phrased from this can never contradict the colour
       beside it. It lives here, not on a page, because the ISBE roster and the staff
       portal both explain these cells and had grown their own near-duplicate copies —
       which is how one of them ended up saying "the ASQ upload" on an ASE cell.

       `tool` is ASQ or ASE, named from the field so the wording is right for both. */
    function screeningNeeds(studentId, field) {
        var tool = screeningTool(field);
        var parts = [
            ['the ' + tool + ' upload', !!screeningUpload(studentId, field)],
            ['the entered scores', hasForm(studentId, field)],
            ['the parent signature', hasSignature(studentId, field, 'parent')],
            ['the staff signature', hasSignature(studentId, field, 'staff')]
        ];
        var have = [], need = [];
        parts.forEach(function (p) { (p[1] ? have : need).push(p[0]); });
        return { tool: tool, have: have, need: need };
    }

    /* "a", "a and b", "a, b and c" — for reading a list out inside a sentence.
       Shared so the two pages' tooltips punctuate identically. */
    function phraseList(items) {
        var a = items || [];
        if (!a.length) return '';
        if (a.length === 1) return a[0];
        return a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
    }

    /* ── Compliance roll-up ────────────────────────────────────────────────
       Counts how many children's files would survive a review of these fields,
       and separates the two ways a file can fail: nothing there at all, or a
       tick with nothing behind it. The second used to be counted as complete.

       roster    the children in scope (already filtered to the program). Each child's
                 own PFA_PI_na decides whether a bare tick counts: PI children need a
                 real form, everyone else (PFA, non-PI rooms) may complete on a tick.
       fields    the item's childFields
       tracking  { studentId: { Field: bool } }, the caller's ISBETracking map  */
    function rollup(fields, roster, tracking) {
        if (!fields || !fields.length) return null;
        var out = {
            total: roster.length, complete: 0,
            missing: [],          // children with at least one field not done
            unbacked: [],         // children with at least one tick and no form
            fields: fields.slice()
        };
        roster.forEach(function (s) {
            var t = (tracking && tracking[s.Id]) || {};
            var isPI = String(s.PFA_PI_na || '').trim().toUpperCase() === 'PI';
            var anyMissing = false, anyUnbacked = false;
            fields.forEach(function (f) {
                var st = state(s.Id, f, !!t[f], isPI);
                if (st === 'tick-only') { anyUnbacked = true; anyMissing = true; }
                else if (st === 'none') anyMissing = true;
                // 'partial' is retained for any future half-done backed field; screenings
                // no longer produce it (scored summary alone completes them).
                else if (st === 'partial') anyMissing = true;
            });
            if (anyUnbacked) out.unbacked.push(s);
            if (anyMissing) out.missing.push(s); else out.complete++;
        });
        return out;
    }

    /* Which compliance items a checklist field is evidence for, derived from the
       items' own childFields rather than declared a second time here. A field can
       serve more than one item, so matches are collected.

       itemLists is [{ program: 'PI', items: PICC_ITEMS }, ...]. */
    function indexItems(itemLists) {
        var index = {};
        (itemLists || []).forEach(function (list) {
            (list.items || []).forEach(function (item) {
                (item.childFields || []).forEach(function (f) {
                    if (!index[f]) index[f] = [];
                    index[f].push({ program: list.program, num: item.num, title: item.title });
                });
            });
        });
        return index;
    }

    window.ChildForms = {
        load: load,
        loadFiles: loadFiles,
        loadSignatures: loadSignatures,
        BACKED_FIELDS: BACKED_FIELDS,
        SCREENING_FIELDS: SCREENING_FIELDS,
        REPORT_FIELDS: REPORT_FIELDS,
        isBacked: isBacked,
        isScreening: isScreening,
        isReport: isReport,
        hasForm: hasForm,
        formDate: formDate,
        mark: mark,
        markFile: markFile,
        markSignature: markSignature,
        unmarkSignature: unmarkSignature,
        hasFile: hasFile,
        fileFor: fileFor,
        screeningUpload: screeningUpload,
        SCREENING_UPLOAD_KINDS: SCREENING_UPLOAD_KINDS,
        hasSignature: hasSignature,
        state: state,
        isDone: isDone,
        screeningTool: screeningTool,
        screeningNeeds: screeningNeeds,
        phraseList: phraseList,
        REPORT_CARDS: REPORT_CARDS,
        reportCardDue: reportCardDue,
        reportCardDues: reportCardDues,
        REPORT_MIN_DAYS: REPORT_MIN_DAYS,
        setStartDates: setStartDates,
        reportCardApplies: reportCardApplies,
        reportNA: reportNA,
        rollup: rollup,
        indexItems: indexItems,
        get loadState() { return loadState; },
        get filesState() { return filesState; },
        get year() { return loadedYear; },
        // Exposed for tests and for a page that wants the raw index.
        get all() { return forms; },
        _set: function (f, st) { forms = f || {}; loadState = st || 'ready'; },
        // Tests set the upload index directly, same as _set does for forms.
        _setFiles: function (f) { files = f || {}; },
        // Tests set the signature index directly, same shape loadSignatures builds.
        _setSignatures: function (s) { sigs = s || {}; }
    };
})();
