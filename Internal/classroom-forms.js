/* classroom-forms.js — shared child-record form modals for the PFA/PI system.

   ONE source of truth for the three per-child forms — Parent Interview,
   Permission Slip and Screening (ASQ-3 / ASQ:SE-2) — plus their signature pads,
   printing, Print All, and the screening-deadline helpers.

   Used by TWO pages:
     • isbe.html        — the [form] links in the roster / compliance / follow-up
                          views open these modals.
     • staff-portal.html — the My Classroom tab opens the same modals.

   Before this file existed the code lived only in isbe.html, so putting the
   classroom checklist in My Page would have meant a second copy of all of it.
   Extracting it here means a change to a form (a new field, a changed screening
   rule, a signature tweak) happens in one place and both pages stay in step.

   HOW IT GETS ITS DATA
   The forms need the student list, classrooms, tracking flags, screenings, the
   year in view, and the signature index — all of which each host page already
   loads for its own reasons. Rather than reach into either page's variables,
   the host registers a small context object once (CofpForms.init({...})) and the
   module reads through it. That keeps the two pages' data-loading untouched and
   this file free of any assumption about where the data lives.

   The modal markup and the .pi-* / print CSS are injected by this file on init,
   so neither HTML page carries its own copy of ~370 lines of modal markup. */
(function (global) {
    'use strict';

    var SCREENING_DEADLINE_DAYS = 45;
    var SCHOOL_YEAR_START_MONTH_DAY = '09-08';   // September 8 — change only if the first day of school moves.

    // ── Host context ──────────────────────────────────────────────────────────
    // Filled by init(). Every accessor is a function so the host can keep its own
    // state live: we always read the current value, never a snapshot.
    var ctx = null;

    function students()      { return ctx.getStudents() || []; }
    function classrooms()    { return ctx.getClassrooms() || []; }
    function tracking()      { return ctx.getTracking() || {}; }
    function screening()     { return ctx.getScreening() || {}; }
    function year()          { return ctx.getYear(); }
    function apiFetch()      { return ctx.apiFetch.apply(null, arguments); }
    function ChildForms()    { return ctx.ChildForms; }
    // Optional hooks — a host that does not have them gets safe no-ops.
    function refreshActiveView() { if (ctx.refreshActiveView) ctx.refreshActiveView(); }
    function activeProgram() { return ctx.getActiveProgram ? ctx.getActiveProgram() : null; }
    function activeRoom()    { return ctx.getActiveRoom ? ctx.getActiveRoom() : null; }
    function rosterForPrint() { return ctx.classroomRoster ? ctx.classroomRoster(activeRoom()) : null; }

    // yearQS: append the year in view as a query string, matching isbe.html's helper.
    function yearQS(path) {
        var y = year();
        if (!y) return path;
        return path + (path.indexOf('?') === -1 ? '?' : '&') + 'year=' + encodeURIComponent(y);
    }

    // ── Small shared helpers (ported verbatim from isbe.html) ──────────────────
    function yesNo(v) {
        if (v === true || v === 1 || v === '1') return 'Yes';
        if (typeof v === 'string' && v.trim().toLowerCase() === 'yes') return 'Yes';
        return 'No';
    }

    function sortByName(a, b) {
        var cmp = (a.Last_Name || '').localeCompare(b.Last_Name || '', undefined, { sensitivity: 'base' });
        return cmp !== 0 ? cmp : (a.First_Name || '').localeCompare(b.First_Name || '', undefined, { sensitivity: 'base' });
    }

    function sortByRoomThenName(a, b) {
        var ra = parseInt(a.RoomNumber), rb = parseInt(b.RoomNumber);
        var aNum = isNaN(ra) ? Infinity : ra, bNum = isNaN(rb) ? Infinity : rb;
        if (aNum !== bNum) return aNum - bNum;
        return sortByName(a, b);
    }

    function daysBetween(a, b) {
        var d1 = new Date(a), d2 = new Date(b);
        if (isNaN(d1) || isNaN(d2)) return null;
        return Math.round((d2 - d1) / 86400000);
    }

    function schoolYearStartDate(y) {
        var start = parseInt(String(y || year()).split('-')[0], 10);
        return isNaN(start) ? null : start + '-' + SCHOOL_YEAR_START_MONTH_DAY;
    }

    function screeningAnchorDate(student, y) {
        var yearStart = schoolYearStartDate(y);
        var enrolled = student.Start_Date || null;
        if (!enrolled) return yearStart;
        if (!yearStart) return enrolled;
        return enrolled > yearStart ? enrolled : yearStart;
    }

    function isLateEnrollee(student, y) {
        var yearStart = schoolYearStartDate(y);
        if (!yearStart || !student.Start_Date) return false;
        var into = daysBetween(yearStart, student.Start_Date);
        return into !== null && into > SCREENING_DEADLINE_DAYS;
    }

    function screeningDeadline(student, screeningDate, y) {
        var anchor = screeningAnchorDate(student, y);
        if (!anchor) return null;
        if (screeningDate) {
            var used = daysBetween(anchor, screeningDate);
            if (used === null) return null;
            if (used < 0) return { state: 'ok', text: 'on file' };
            return used <= SCREENING_DEADLINE_DAYS
                ? { state: 'ok', text: 'day ' + used }
                : { state: 'late', text: used + 'd (late)' };
        }
        var today = new Date().toISOString().split('T')[0];
        if (today < anchor) return { state: 'ok', text: 'not started' };
        var elapsed = daysBetween(anchor, today);
        if (elapsed === null) return null;
        var left = SCREENING_DEADLINE_DAYS - elapsed;
        if (left < 0) return { state: 'overdue', text: Math.abs(left) + 'd overdue' };
        if (left <= 10) return { state: 'due', text: left + 'd left' };
        return { state: 'ok', text: left + 'd left' };
    }

    /* The checklist column a screening type+period maps to. One place, so
       openScreening, saveScreening and the questionnaire upload all agree. */
    function screeningField(type, period) {
        var beg = period === 'Beginning';
        if (type === 'ASQ-3') return beg ? 'BegASQ' : 'EndASQ';
        return beg ? 'BegASE' : 'EndASE';   // ASQ:SE-2
    }

    /* Open uploaded child evidence WITH the current page's credentials. A normal href
       cannot attach X-Staff-Token, so navigating straight to /api/doc-file returns
       Unauthorized even though the person is signed in. Open a blank tab during the
       click (so popup blockers allow it), fetch the protected bytes through apiFetch,
       then point that tab at a temporary blob URL. */
    function openUploadedFile(rel, name) {
        if (!rel) return;
        var tab = null;
        try {
            tab = window.open('about:blank', '_blank');
            if (tab) tab.opener = null;
        } catch (e) { tab = null; }
        apiFetch('/api/doc-file?path=' + encodeURIComponent(rel))
            .then(function (res) {
                if (!res.ok) throw new Error(res.status === 401 ? 'Your sign-in was not accepted' : ('HTTP ' + res.status));
                return res.blob();
            })
            .then(function (blob) {
                var u = URL.createObjectURL(blob);
                if (tab && !tab.closed) tab.location.replace(u);
                else {
                    var a = document.createElement('a');
                    a.href = u; a.target = '_blank'; a.rel = 'noopener';
                    document.body.appendChild(a); a.click(); a.remove();
                }
                setTimeout(function () { URL.revokeObjectURL(u); }, 60000);
            })
            .catch(function (e) {
                if (tab && !tab.closed) tab.close();
                alert('Could not open "' + (name || 'uploaded file') + '": ' + e.message);
            });
    }

    /* Draw the state of an upload slot: a green "on file" line with a View action, or
       a grey prompt when nothing is filed yet. rec is { on, name, relPath } or null. */
    function setUploadStatus(elId, rec, emptyText) {
        var el = document.getElementById(elId);
        if (!el) return;
        if (rec && rec.on) {
            var link = rec.relPath
                ? ' \u2014 <a href="#" class="cls-upload-view">view</a>'
                : '';
            el.innerHTML = '\u2713 On file: ' + escapeHtml(rec.name || 'uploaded') + link;
            el.style.color = '#166534';
            var view = el.querySelector('.cls-upload-view');
            if (view) view.addEventListener('click', function (e) {
                e.preventDefault();
                openUploadedFile(rec.relPath, rec.name);
            });
        } else {
            el.textContent = emptyText || 'Nothing uploaded yet.';
            el.style.color = '#64748b';
        }
    }

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    /* Upload one child evidence file (a parent questionnaire or a report card) to the
       child's folder via /api/child-file-upload. Multipart, so the credentials are
       attached by hand and Content-Type is left for the browser to set with its own
       boundary — the same shape as the staff-file upload. Returns the server's JSON,
       or throws. */
    async function uploadChildFile(studentId, field, kind, file) {
        var form = new FormData();
        form.append('file', file, file.name);
        var headers = (global.CofpAuth && CofpAuth.headers) ? CofpAuth.headers() : {};
        // Some hosts sign requests with a plain object; strip any JSON content type.
        var h = {};
        Object.keys(headers).forEach(function (k) {
            if (k.toLowerCase() !== 'content-type') h[k] = headers[k];
        });
        var url = '/api/child-file-upload?studentId=' + encodeURIComponent(studentId)
            + '&field=' + encodeURIComponent(field) + '&kind=' + encodeURIComponent(kind)
            + '&year=' + encodeURIComponent(year());
        var res = await fetch(url, { method: 'POST', headers: h, body: form });
        var d = await res.json();
        if (!res.ok || !d.success) throw new Error((d && d.error) || ('HTTP ' + res.status));
        return d;
    }

    function computeScreeningFlag(type, body) {
        if (type === 'ASQ-3') {
            var st = [body.commStatus, body.grossStatus, body.fineStatus, body.problemStatus, body.personalStatus];
            if (st.indexOf('Below') !== -1) return 'concern';
            if (st.indexOf('Monitor') !== -1) return 'monitor';
            return 'ok';
        }
        if (body.seResult === 'Above') return 'concern';
        if (body.seResult === 'Monitor') return 'monitor';
        return 'ok';
    }

    /* Age in whole months ON the screening date (asOf), not today. Same rule and same
       reasons as calcAgeMonths in isbe.html: the ASQ interval and cutoffs follow the age
       on the day it was administered, the day of the month counts, and dates are read as
       local calendar dates (new Date('YYYY-MM-DD') is UTC, the evening before here). */
    function ymdLocal(s) {
        var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '').trim());
        if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
        var d = new Date(s);
        return isNaN(d) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate());
    }
    function calcAgeMonths(birthDate, asOf) {
        var bd = ymdLocal(birthDate);
        if (!bd) return '';
        var at = asOf ? ymdLocal(asOf) : null;
        var onDate = !!at;
        if (!at) { var n = new Date(); at = new Date(n.getFullYear(), n.getMonth(), n.getDate()); }
        var months = (at.getFullYear() - bd.getFullYear()) * 12 + (at.getMonth() - bd.getMonth());
        if (at.getDate() < bd.getDate()) months--;
        if (months < 0) return '';
        return months + ' month' + (months === 1 ? '' : 's') + (onDate ? '' : ' (today \u2014 no screening date yet)');
    }
    function refreshScreeningAge() {
        var dob = document.getElementById('scrDOB'), dt = document.getElementById('scrDate'), out = document.getElementById('scrAge');
        if (!dob || !out) return;
        out.textContent = calcAgeMonths(dob.textContent, dt && dt.value) || '\u2014';
    }

    function getRoom(roomNum) {
        var r = classrooms().find(function (c) { return String(c.RoomNumber) === String(roomNum); });
        return r ? r.Room : roomNum;
    }

    function getTeacher(roomNum) {
        var r = classrooms().find(function (c) { return String(c.RoomNumber) === String(roomNum); });
        return r ? r.TeacherDescription : '';
    }

    // The checklist columns a teacher is responsible for, shared so the classroom
    // view and Print All agree on which forms exist and which field each maps to.
    var COLUMNS = [
        { field: 'PermissionSlip', teacher: true, label: 'Permission<br>Slip' },
        // Parent Interview moved OFF the classroom card: it is an admin duty completed
        // (and printed) from the ISBE roster's admin columns, not by the teacher here.
        { field: 'BegASQ', teacher: true, label: 'Beg ASQ' },
        { field: 'BegASE', teacher: true, label: 'Beg ASE' },
        /* Three report cards in chronological order. Field names are historical and do
           not match the terms — MidYearReport is Winter, EndYearReport is Spring. The
           terms and due dates come from ChildForms.REPORT_CARDS. */
        { field: 'FallReport', teacher: true, label: 'Fall<br>Report Card' },
        { field: 'MidYearReport', teacher: true, label: 'Winter<br>Report Card' },
        { field: 'EndASQ', teacher: true, label: 'End ASQ' },
        { field: 'EndASE', teacher: true, label: 'End ASE' },
        { field: 'EndYearReport', teacher: true, label: 'Spring<br>Report Card' }
        // Screening results shared with the parent (PICC PI10.H) is NOT shown on the
        // classroom card: that evidence is carried by the parent/teacher signatures on
        // the screening cards above. The ScreeningResultsShared field, its modal and its
        // compliance mapping still exist elsewhere; it just has no chip here.
    ];
    var SCREENING_FIELDS = ['BegASQ', 'BegASE', 'EndASQ', 'EndASE'];
    // A column has a form behind it when opening it produces a modal. Mid/End year
    // report cards are tick-only, so they are deliberately excluded.
    function columnHasForm(field) {
        return field === 'PermissionSlip'
            || field === 'ScreeningResultsShared'
            || SCREENING_FIELDS.indexOf(field) !== -1;
    }

    // ── Signatures ─────────────────────────────────────────────────────────────
    function sigKey(studentId, field, role) {
        return String(studentId) + '|' + field + '|' + role;
    }
    function signatureFor(studentId, field, role) {
        return (ctx.getSignatures() || {})[sigKey(studentId, field, role)] || null;
    }
    // Loading the signature index is the host's job (it does it in its own init
    // alongside its other data), but the module offers this so a host without its
    // own loader can borrow one.
    async function loadSignatures(y) {
        var out = {};
        try {
            var res = await apiFetch('/api/child-signatures?year=' + encodeURIComponent(y));
            if (!res.ok) throw new Error('HTTP ' + res.status);
            var d = await res.json();
            (d.signatures || []).forEach(function (s) {
                out[sigKey(s.StudentId, s.FormField, s.Role)] = s;
            });
        } catch (e) {
            console.warn('Could not load signatures', e);
        }
        if (ctx.setSignatures) ctx.setSignatures(out);
        return out;
    }

    // The live pads on whichever modal is open, keyed by the element they live in.
    var sigPads = {};

    function mountSigPad(hostId, studentId, field, role, opts) {
        var host = document.getElementById(hostId);
        if (!host || !global.SignPad) return;
        opts = opts || {};
        var pad = global.SignPad.create(host);
        sigPads[hostId] = { pad: pad, field: field, role: role, studentId: studentId,
                            label: opts.label || '', printedName: opts.printedName || '',
                            dateField: opts.dateField || '' };
        var existing = signatureFor(studentId, field, role);
        /* Repopulate the printed-name box from the stored SignedName for THIS child, so
           reopening a signed form shows the name that was entered (it was being saved but
           never read back — the "Daniel Beyer's box is blank" symptom). openScreening
           cleared it first, so a child with no signature on file correctly shows blank. */
        if (opts.printedName) {
            var pnEl = document.getElementById(opts.printedName);
            if (pnEl) pnEl.value = (existing && existing.SignedName) ? existing.SignedName : '';
        }
        /* The standalone signature IMAGE (SigImagePath) is the only thing the pad can
           redraw — RelPath is the whole signed form as a PDF, which an <img> cannot
           render. We no longer fall back to RelPath for display: a PDF never loads, so
           it left the pad blank while the status still claimed "Signed" — the confusing
           blank-but-signed box. When there IS an image we draw it; when a row is signed
           but has no usable image, we say so honestly and offer the filed PDF. */
        var sigImg = (existing && existing.SigImagePath) ? existing.SigImagePath : '';
        var signedStamp = existing && existing.SignedAt ? ' ' + existing.SignedAt.slice(0, 10) : '';
        if (sigImg) {
            /* Fetch the on-file signature WITH credentials and hand the pad a blob URL.
               A bare <img src="/api/doc-file?..."> is a plain GET that carries no auth
               header, so the thumbnail came back Unauthorized and showed blank. */
            (function (p, rel) {
                apiFetch('/api/doc-file?path=' + encodeURIComponent(rel))
                    .then(function (r) { return r.ok ? r.blob() : null; })
                    .then(function (b) {
                        if (b) p.showExisting(URL.createObjectURL(b), function () {
                            p.setStatus('Signed' + signedStamp + ' \u2014 on file (open the filed copy to view). '
                                + 'Press Clear to sign again.', '#166534');
                        });
                        else p.setStatus('Signed' + signedStamp + ' \u2014 on file. Press Clear to sign again.', '#166534');
                    })
                    .catch(function () {
                        p.setStatus('Signed' + signedStamp + ' \u2014 on file. Press Clear to sign again.', '#166534');
                    });
            })(pad, sigImg);
            pad.setStatus('Signed' + signedStamp + ' \u2014 press Clear to sign again', '#166534');
        } else if (existing && existing.SignedAt) {
            // Signed (there's a dated row) but no drawn image to redisplay — an older
            // row filed before the signature image was kept. Be honest, don't fake ink.
            pad.setStatus('Signed' + signedStamp + ' \u2014 on file as a signed PDF (no on-screen copy to show). '
                + 'Press Clear to sign again.', '#166534');
        } else if (field === 'PermissionSlip') {
            // The Permission Slip has no Print button (sign-and-save only, no paper
            // copy), so the note only mentions the on-screen signature.
            pad.setStatus('Not signed yet. Hand the screen to the parent to sign, then Save.', '#64748b');
        } else {
            pad.setStatus('Not signed yet. Hand the screen to the parent, or print and scan the '
                + 'signed sheet into the child\u2019s file.', '#64748b');
        }
        setTimeout(function () { pad.refresh(); }, 30);
    }

    /* Re-fit every mounted signature pad now that its modal is actually visible.

       A canvas sized while its modal is display:none gets a zero-size backing store
       and bails out of fit(); the canvas then renders at its default 300x150 while
       CSS stretches it to fill the wrapper. Pointer coordinates are measured in the
       stretched (displayed) space but drawn into the unscaled backing store, so ink
       lands offset and mis-scaled from the pen tip — the "half an inch up and to the
       right" the stylus showed. mountSigPad's own 30ms refresh often fires during the
       await before the modal opens, so it re-fits while still hidden and misses. This
       runs after .open is set, across two animation frames so layout has settled. */
    function refreshSigPads() {
        var doFit = function () {
            Object.keys(sigPads).forEach(function (k) {
                if (sigPads[k] && sigPads[k].pad && sigPads[k].pad.refresh) sigPads[k].pad.refresh();
            });
        };
        requestAnimationFrame(function () { requestAnimationFrame(doFit); });
    }

    async function fileSignedForm(studentId, field, content, fileEvenIfUnsigned) {
        var padsForField = Object.keys(sigPads)
            .map(function (k) { return sigPads[k]; })
            .filter(function (e) { return e.field === field; });
        var drawn = padsForField.filter(function (e) { return e.pad.drawn; });
        // Roles whose on-file signature the user explicitly CLEARED (and did not
        // re-sign). Forwarded so the server removes them instead of reusing the stored
        // signature — without this an un-sign silently comes back on the next save.
        var clearedRoles = padsForField
            .filter(function (e) { return e.pad.cleared && !e.pad.drawn; })
            .map(function (e) { return e.role; });
        if (!drawn.length && !clearedRoles.length && !fileEvenIfUnsigned) return [];

        var student = students().find(function (s) { return String(s.Id) === String(studentId); });
        var payload = {
            studentId: studentId,
            year: year(),
            program: student && student.PFA_PI_na === 'PFA' ? 'PFA' : 'PI',
            childName: student ? student.Last_Name + ', ' + student.First_Name : '',
            field: field,
            formTitle: content.formTitle,
            rows: content.rows || [],
            blocks: content.blocks || [],
            capturedOn: navigator.userAgent.slice(0, 55),
            // Only the Parent Interview files a blank-signature PDF; a screening re-file
            // reuses the existing signature server-side (Option A) rather than filing blank.
            allowUnsigned: field === 'ParentInterview',
            // Roles the user explicitly cleared, so the server drops them rather than
            // reusing the stored signature.
            clearedRoles: clearedRoles,
            signatures: []
        };
        drawn.forEach(function (e) {
            var url = e.pad.toDataUrl();
            if (!url) return;
            payload.signatures.push({
                role: e.role, label: e.label,
                name: e.printedName ? (document.getElementById(e.printedName) || {}).value || '' : '',
                date: e.dateField ? (document.getElementById(e.dateField) || {}).value || '' : '',
                dataUrl: url
            });
        });
        if (!payload.signatures.length && !fileEvenIfUnsigned) return [];

        try {
            var res = await apiFetch('/api/child-signed-form', {
                method: 'POST', body: JSON.stringify(payload)
            });
            var d = await res.json();
            if (!res.ok || !d.success) {
                // Re-file of a never-signed form: nothing to refresh yet, not a failure.
                if (fileEvenIfUnsigned && !drawn.length
                    && /nothing to file/i.test((d && d.error) || '')) {
                    return [];
                }
                drawn.forEach(function (e) { e.pad.setStatus('\u26a0 Not filed', '#b91c1c'); });
                return [(d && d.error) || 'the signed document was not filed'];
            }
            var sigs = ctx.getSignatures() || {};
            var sigImages = d.sigImages || {};
            payload.signatures.forEach(function (s) {
                sigs[sigKey(studentId, field, s.role)] = {
                    StudentId: String(studentId), FormField: field, Role: s.role,
                    SignedName: s.name, RelPath: d.relPath,
                    SigImagePath: sigImages[s.role] || '',
                    SignedAt: new Date().toISOString().slice(0, 10)
                };
                // Mirror into ChildForms' own signature store so a screening cell can
                // flip to green immediately — its completion rule now needs both the
                // parent and staff signatures, which it reads from here.
                if (ChildForms() && ChildForms().markSignature) {
                    ChildForms().markSignature(studentId, field, s.role);
                }
            });
            // Drop any explicitly-cleared role from both signature stores so the cell
            // reflects the removal immediately (and does not read as still-signed).
            clearedRoles.forEach(function (role) {
                delete sigs[sigKey(studentId, field, role)];
                if (ChildForms() && ChildForms().unmarkSignature) {
                    ChildForms().unmarkSignature(studentId, field, role);
                }
            });
            if (ctx.setSignatures) ctx.setSignatures(sigs);
            drawn.forEach(function (e) { e.pad.setStatus('\u2713 Filed as ' + d.name, '#166534'); });
            if (ctx.onDocsChanged) ctx.onDocsChanged();
            return [];
        } catch (e) {
            drawn.forEach(function (p) { p.pad.setStatus('\u26a0 Not filed: ' + e.message, '#b91c1c'); });
            return [e.message];
        }
    }

    // ── Parent Interview ───────────────────────────────────────────────────────
    var currentInterviewStudentId = null;

    var INTAKE_RISK_FACTORS = [
        ['ScreeningDelayNoEi', 'Screening-indicated delay, no EI referral'],
        ['ParentEll', 'Parent is an English language learner'],
        ['IncomeBelow50Fpl', 'Income at or below 50% FPL'],
        ['Homeless', 'Homeless / unstable housing'],
        ['FosterAdopted', 'Foster or adopted'],
        ['IEP', 'IEP'],
        ['EarlyIntervention', 'Early Intervention history'],
        ['AbuseHistory', 'Abuse / domestic violence'],
        ['MentalIllness', 'Mental illness in home'],
        ['DcfsInvolvement', 'DCFS involvement'],
        ['SubstanceAbuse', 'Substance abuse in home'],
        ['CaregiverOther', 'Other caregiver'],
        ['FamilyDeath', 'Death in family'],
        ['LowBirthWeight', 'Low birth weight'],
        ['ParentIncarcerated', 'Parent incarcerated'],
        ['TeenParent', 'Teen parent'],
        ['NoHSDiploma', 'No HS diploma'],
        ['BornOutsideUS', 'Born outside US'],
        ['NonEnglishHome', 'Non-English home'],
        ['ActiveMilitary', 'Active military']
    ];

    var PROGRAM_LABELS = { '0-2': 'Infant & Toddler', '2-3': '2-Year Olds', '3-5': 'Pre-School', 'ba': 'Before & Afterschool' };

    async function openInterview(studentId) {
        currentInterviewStudentId = studentId;
        var student = students().find(function (s) { return String(s.Id) === String(studentId); });
        if (!student) return;

        /* Any uploaded signed scan is final: open it directly rather than showing a
           second, blank electronic form. Matches isbe.html exactly. */
        var cfEarly = ChildForms();
        var existingScan = cfEarly && cfEarly.fileFor
            ? cfEarly.fileFor(studentId, 'ParentInterview', 'interviewform') : null;
        if (existingScan && existingScan.relPath) {
            openDoc(existingScan.relPath, existingScan.name || 'Parent Interview', true);
            return;
        }

        /* The whole state Parent Interview Form is rendered from PI_INTERVIEW_SCHEMA in
           pi-interview-schema.js, the SAME module isbe.html and the parent portal use,
           so all three render the identical form. Bail loudly if the host page forgot to
           load it rather than opening a broken half-form. */
        if (typeof renderInterviewForm !== 'function') {
            alert('The Parent Interview form could not load (pi-interview-schema.js is missing on this page).');
            return;
        }

        document.getElementById('piModalTitle').textContent = 'Parent Interview \u2013 ' + student.First_Name + ' ' + student.Last_Name;
        document.getElementById('piChildName').textContent = student.First_Name + ' ' + student.Last_Name;
        document.getElementById('piDOB').textContent = student.Birth_date || '\u2014';
        document.getElementById('piRoom').textContent = getRoom(student.RoomNumber) || '\u2014';

        var oldCarry = document.getElementById('piCarryNote');
        if (oldCarry) oldCarry.remove();

        // Render the full schema form fresh (clears any prior child's values).
        renderInterviewForm();
        document.getElementById('piDate').value = new Date().toISOString().split('T')[0];
        document.getElementById('piParentSig').value = '';
        document.getElementById('piStaffSig').value = '';
        document.getElementById('piPreferredLanguage').value = '';
        document.getElementById('piTranslatorNeeded').value = '';
        document.getElementById('piTranslatorArrangements').value = '';
        document.getElementById('piSavedBadge').style.display = 'none';

        // Seed the always-known header bits before any pre-enrollment lookup returns.
        piSetFieldValue('childFullName', student.First_Name + ' ' + student.Last_Name);
        piSetFieldValue('childDob', student.Birth_date || '');

        sigPads = {};
        mountSigPad('piParentSigPad', studentId, 'ParentInterview', 'parent',
            { label: 'Parent/Guardian signature', printedName: 'piParentSig', dateField: 'piDate' });
        mountSigPad('piStaffSigPad', studentId, 'ParentInterview', 'staff',
            { label: 'Staff signature', printedName: 'piStaffSig', dateField: 'piDate' });

        // Prefill from pre-enrollment + enrollment (best-effort), then load any saved
        // interview on top so a saved answer always wins over a prefill.
        await prefillInterviewForm(studentId, student);
        try {
            var res = await apiFetch(yearQS('/api/parent-interview/' + studentId));
            var data = await res.json();
            if (data && data.Id) {
                document.getElementById('piDate').value = data.InterviewDate || '';
                document.getElementById('piParentSig').value = data.ParentSignature || '';
                document.getElementById('piStaffSig').value = data.StaffSignature || '';
                if (data.PreferredLanguage) document.getElementById('piPreferredLanguage').value = data.PreferredLanguage;
                document.getElementById('piTranslatorNeeded').value = data.TranslatorNeeded || '';
                document.getElementById('piTranslatorArrangements').value = data.TranslatorArrangements || '';
                // The full form lives in FormData JSON; fall back to the mapped columns
                // for interviews saved before the schema overhaul.
                var fd = null;
                if (data.FormData) { try { fd = JSON.parse(data.FormData); } catch (e) { fd = null; } }
                if (fd) {
                    loadInterviewForm(fd);
                } else {
                    piSetFieldValue('parentGoals', data.ParentGoals || '');
                    piSetFieldValue('parentConcerns', data.ParentConcerns || '');
                    piSetFieldValue('childStrengths', data.ChildStrengths || '');
                    piSetFieldValue('additionalNotes', data.Notes || '');
                }
            } else {
                /* No interview for this year yet. For a returning child, carry the most
                   recent PRIOR year's answers forward as a starting point so this is an
                   update, not a blank restart. */
                await carryForwardInterview(studentId);
            }
        } catch (e) { console.error('Failed to load interview', e); }

        // Existing scanned paper form on file? (Shown in the scan-upload row.)
        var scanFileInput = document.getElementById('piScanFile');
        if (scanFileInput) scanFileInput.value = '';
        var cfScan = ChildForms();
        var scanOnFile = cfScan && cfScan.fileFor ? cfScan.fileFor(studentId, 'ParentInterview', 'interviewform') : null;
        setUploadStatus('piScanStatus', scanOnFile
            ? { on: true, name: scanOnFile.name, relPath: scanOnFile.relPath }
            : null, 'No signed form on file yet.');

        document.getElementById('piOverlay').classList.add('open');
        refreshSigPads();
    }

    /* Prefill the schema form from the enrollment row (already in `student`) and the
       pre-enrollment intake record. The crosswalk lives in pi-interview-schema.js so
       the parent portal prefills identically. Only mapped fields with a source value
       are filled, and each is tinted so staff see what came from the record. */
    async function prefillInterviewForm(studentId, student) {
        var intake = null;
        try {
            var res = await apiFetch('/api/student-intake/' + studentId);
            intake = await res.json();
        } catch (e) { intake = null; }
        var filled = (typeof applyInterviewPrefill === 'function')
            ? applyInterviewPrefill(student, intake) : 0;
        var note = document.getElementById('piPrefillNote');
        if (note) {
            if (filled && typeof piPrefillNoteText === 'function') note.textContent = piPrefillNoteText(filled);
            note.style.display = filled ? 'block' : 'none';
        }
    }

    /* Pull the newest interview from an earlier year and pre-fill the narrative +
       language fields so a returning child's interview starts from last year rather
       than blank. Best-effort: on any failure the form simply stays empty. Shows a
       small "carried forward" note so staff know to review and update it. */
    async function carryForwardInterview(studentId) {
        try {
            var res = await apiFetch('/api/parent-interview/' + studentId + '?priorTo=' + encodeURIComponent(year()));
            var prior = await res.json();
            if (!prior || !prior.Id) return;
            // Prefer the whole prior-year form (schema FormData JSON); fall back to the
            // mapped narrative columns for interviews saved before the schema overhaul.
            var pfd = null;
            if (prior.FormData) { try { pfd = JSON.parse(prior.FormData); } catch (e) { pfd = null; } }
            if (pfd && typeof loadInterviewForm === 'function') {
                loadInterviewForm(pfd);
            } else if (typeof piSetFieldValue === 'function') {
                piSetFieldValue('parentGoals', prior.ParentGoals || '');
                piSetFieldValue('parentConcerns', prior.ParentConcerns || '');
                piSetFieldValue('childStrengths', prior.ChildStrengths || '');
                piSetFieldValue('additionalNotes', prior.Notes || '');
            }
            if (prior.PreferredLanguage) document.getElementById('piPreferredLanguage').value = prior.PreferredLanguage;
            if (prior.TranslatorNeeded) document.getElementById('piTranslatorNeeded').value = prior.TranslatorNeeded;
            if (prior.TranslatorArrangements) document.getElementById('piTranslatorArrangements').value = prior.TranslatorArrangements;
            // A visible cue on the modal title area that this is last year's content.
            var title = document.getElementById('piModalTitle');
            if (title && title.textContent.indexOf('(carried forward') === -1) {
                title.insertAdjacentHTML('afterend',
                    '<div id="piCarryNote" style="font-size:0.72rem;color:#b45309;font-weight:600;margin:2px 0 0;">'
                    + 'Pre-filled from last year\u2019s interview \u2014 review, update, and sign for this year.</div>');
            }
        } catch (e) { /* leave blank on failure */ }
    }

    async function loadIntakeRecord(studentId) {
        var meta = document.getElementById('piIntakeMeta');
        var body = document.getElementById('piIntakeBody');
        meta.textContent = '';
        body.innerHTML = '<div style="font-size:0.78rem;color:#9ca3af;">Loading intake record\u2026</div>';
        try {
            var res = await apiFetch('/api/student-intake/' + studentId);
            var d = await res.json();
            if (!d || !d.found) {
                meta.textContent = '';
                body.innerHTML = '<div style="font-size:0.78rem;color:#9ca3af;">No pre-enrollment record on file for this child. '
                    + 'Children enrolled before the online form went live will not have one.</div>';
                return;
            }
            var submitted = (d.SubmittedAt || '').split(' ')[0];
            meta.textContent = '\u00b7 submitted ' + (submitted || 'unknown') + (d.MatchType === 'name+dob' ? ' (matched by name + DOB)' : '');
            var yes = function (v) { return String(v).trim().toLowerCase() === 'yes'; };
            var flags = INTAKE_RISK_FACTORS.filter(function (p) { return yes(d[p[0]]); }).map(function (p) {
                return '<span class="pi-flag">' + p[1] + '</span>';
            }).join('');
            var field = function (label, value) {
                return '<div class="pi-field"><label>' + label + '</label><div class="pi-value">' + (value || '\u2014') + '</div></div>';
            };
            var parent = [d.ParentFirst, d.ParentLast].filter(Boolean).join(' ');
            var program = PROGRAM_LABELS[d.AgeGroup] || d.AgeGroup || '';
            body.innerHTML =
                '<div class="pi-grid three" style="margin-bottom:12px;">'
                + field('Parent / Guardian', parent) + field('Phone', d.Phone) + field('Email', d.Email)
                + '</div>'
                + '<div class="pi-grid three" style="margin-bottom:12px;">'
                + field('Program Applied For', program) + field('Days Requested', d.DaysRequested) + field('Priority Score', d.Score)
                + '</div>'
                + '<div class="pi-grid" style="margin-bottom:12px;">'
                + field('Living Situation', d.LivingSituation) + field('Prior Early Learning', d.PriorEarlyLearning)
                + '</div>'
                + '<div class="pi-field pi-full"><label>Risk Factors Reported at Intake</label>'
                + '<div class="pi-flags">' + (flags || '<span style="font-size:0.78rem;color:#9ca3af;">None reported</span>') + '</div></div>'
                + (d.Notes ? '<div class="pi-field pi-full" style="margin-top:10px;"><label>Intake Notes</label><div class="pi-value" style="white-space:normal;">' + d.Notes + '</div></div>' : '');
        } catch (e) {
            meta.textContent = '';
            body.innerHTML = '<div style="font-size:0.78rem;color:#dc2626;">Could not load intake record.</div>';
        }
    }

    function closeInterview() {
        document.getElementById('piOverlay').classList.remove('open');
        currentInterviewStudentId = null;
    }

    async function saveInterview() {
        if (!currentInterviewStudentId) return;
        var btn = document.getElementById('piSaveBtn');

        // The whole form, serialized from the schema, travels as formData JSON. The few
        // columns the roster and quick reads use are also sent as named fields, pulled
        // from the same serialized values so the two never disagree. Identical to isbe.html.
        var formData = serializeInterviewForm();
        var body = {
            interviewDate: document.getElementById('piDate').value,
            parentGoals: formData.parentGoals || '',
            parentConcerns: formData.parentConcerns || '',
            childStrengths: formData.childStrengths || '',
            notes: formData.additionalNotes || '',
            year: year(),
            parentSignature: document.getElementById('piParentSig').value,
            staffSignature: document.getElementById('piStaffSig').value,
            preferredLanguage: document.getElementById('piPreferredLanguage').value,
            translatorNeeded: document.getElementById('piTranslatorNeeded').value,
            translatorArrangements: document.getElementById('piTranslatorArrangements').value,
            formData: formData
        };
        var missing = [];
        if (!body.preferredLanguage.trim()) missing.push('Preferred Language (PI5.L)');
        if (!body.translatorNeeded) missing.push('Translator Needed (PI5.M)');
        if (!body.translatorArrangements.trim()) missing.push('Translator Arrangements (PI5.M)');
        if (missing.length && !confirm('The PICC requires these sections to be filled in:\n\n  \u2022 '
            + missing.join('\n  \u2022 ') + '\n\nSave anyway?')) {
            return;
        }
        btn.disabled = true;
        btn.textContent = 'Saving...';
        try {
            var res = await apiFetch('/api/parent-interview/' + currentInterviewStudentId, {
                method: 'POST', body: JSON.stringify(body)
            });
            var data = await res.json();
            if (data.success) {
                var t = tracking();
                if (!t[currentInterviewStudentId]) t[currentInterviewStudentId] = {};
                t[currentInterviewStudentId].ParentInterview = 1;
                ChildForms().mark(currentInterviewStudentId, 'ParentInterview', body.interviewDate);
                var student = students().find(function (s) { return String(s.Id) === String(currentInterviewStudentId); });
                var sigProblems = await fileSignedForm(currentInterviewStudentId, 'ParentInterview', {
                    formTitle: 'Prevention Initiative Parent Interview Form',
                    rows: [
                        { label: 'Child', value: student ? student.Last_Name + ', ' + student.First_Name : '' },
                        { label: 'Date of birth', value: student ? (student.Birth_date || '') : '' },
                        { label: 'Interview date', value: body.interviewDate },
                        { label: 'Preferred language', value: body.preferredLanguage },
                        { label: 'Translator needed', value: body.translatorNeeded },
                        { label: 'Translator arrangements', value: body.translatorArrangements }
                    ],
                    // Every answered field, grouped by section, so the filed PDF is the
                    // whole interview and not just the summary boxes.
                    blocks: (typeof interviewFormBlocks === 'function') ? interviewFormBlocks(formData) : []
                }, true);   // file the PDF even when no signature was drawn on the pad
                // Green only once the parent has signed; an unsigned save stays an amber draft.
                if (body.parentSignature || ChildForms().hasSignature(currentInterviewStudentId, 'ParentInterview', 'parent')) {
                    ChildForms().mark(currentInterviewStudentId, 'ParentInterviewSigned', body.interviewDate);
                }
                refreshActiveView();
                if (sigProblems.length) {
                    alert('The interview was saved, but the signed copy was not filed:\n\n' + sigProblems.join('\n'));
                }
                document.getElementById('piSavedBadge').style.display = 'inline-flex';
                setTimeout(function () { document.getElementById('piSavedBadge').style.display = 'none'; }, 3000);
            } else {
                alert('Save failed: ' + (data.error || 'Unknown error'));
            }
        } catch (e) {
            alert('Save failed: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.textContent = 'Save Interview';
        }
    }

    function printInterview() {
        document.getElementById('piOverlay').setAttribute('data-printing', '1');
        window.print();
        document.getElementById('piOverlay').removeAttribute('data-printing');
    }

    /* Attach a signed/scanned paper Parent Interview Form. The scan is authoritative:
       it files in the child's folder, ticks the column, and future opens show it
       directly rather than the electronic editor. Mirrors isbe.html's uploadInterviewScan. */
    async function uploadInterviewScan() {
        if (!currentInterviewStudentId) return;
        var input = document.getElementById('piScanFile');
        var statusEl = document.getElementById('piScanStatus');
        if (!input || !input.files || !input.files.length) {
            if (statusEl) { statusEl.textContent = 'Choose a file first.'; statusEl.style.color = '#b91c1c'; }
            return;
        }
        var file = input.files[0];
        if (file.size > 15 * 1024 * 1024) {
            if (statusEl) { statusEl.textContent = 'That is over 15 MB. A PDF is usually much smaller.'; statusEl.style.color = '#b91c1c'; }
            return;
        }
        var btn = document.getElementById('piScanBtn');
        if (btn) { btn.disabled = true; btn.textContent = 'Uploading\u2026'; }
        if (statusEl) { statusEl.textContent = 'Uploading\u2026'; statusEl.style.color = '#64748b'; }
        try {
            var d = await uploadChildFile(currentInterviewStudentId, 'ParentInterview', 'interviewform', file);
            ChildForms().markFile(currentInterviewStudentId, 'ParentInterview', 'interviewform', d.relPath, d.name);
            var t = tracking();
            if (!t[currentInterviewStudentId]) t[currentInterviewStudentId] = {};
            t[currentInterviewStudentId].ParentInterview = 1;
            setUploadStatus('piScanStatus', { on: true, name: d.name, relPath: d.relPath }, '');
            refreshActiveView();
            closeInterview();
            openDoc(d.relPath, d.name || 'Parent Interview', true);
        } catch (e) {
            if (statusEl) { statusEl.textContent = '\u26a0 ' + e.message; statusEl.style.color = '#b91c1c'; }
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = 'Upload signed form'; }
        }
    }

    // ── Permission Slip ──────────────────────────────────────────────────────
    var currentPSStudentId = null;

    async function openPermissionSlip(studentId) {
        currentPSStudentId = studentId;
        var student = students().find(function (s) { return String(s.Id) === String(studentId); });
        if (!student) return;
        var teacher = getTeacher(student.RoomNumber);
        var schoolYear = year();

        var today = new Date().toISOString().split('T')[0];

        document.getElementById('psModalTitle').textContent = 'Permission Slip \u2013 ' + student.First_Name + ' ' + student.Last_Name;

        document.getElementById('psParentName').value = '';
        document.getElementById('psSchoolYear').value = schoolYear;
        // Every date on the slip defaults to today, since it is normally signed the
        // day it is filled out — staff can change any of them if that is not so
        // (e.g. filling it out after the fact, or a different pickup date).
        document.getElementById('psDate').value = today;
        document.getElementById('psTeacher').value = teacher;
        document.getElementById('psParentSig').value = '';
        document.getElementById('psParentSigDate').value = today;
        document.getElementById('psTeacherSig').value = '';
        document.getElementById('psTeacherSigDate').value = today;
        document.getElementById('psSavedBadge').style.display = 'none';

        sigPads = {};
        mountSigPad('psParentSigPad', studentId, 'PermissionSlip', 'parent',
            { label: 'Parent/Guardian signature', printedName: 'psParentSig', dateField: 'psParentSigDate' });
        mountSigPad('psTeacherSigPad', studentId, 'PermissionSlip', 'staff',
            { label: 'Teacher signature', printedName: 'psTeacherSig', dateField: 'psTeacherSigDate' });

        var hasSavedSlip = false;
        try {
            var res = await apiFetch(yearQS('/api/permission-slip/' + studentId));
            var data = await res.json();
            if (data && data.Id) {
                hasSavedSlip = true;
                document.getElementById('psParentName').value = data.ParentName || '';
                document.getElementById('psSchoolYear').value = data.SchoolYear || schoolYear;
                document.getElementById('psDate').value = data.SignedDate || today;
                document.getElementById('psTeacher').value = data.Teacher || teacher;
                document.getElementById('psParentSig').value = data.ParentSignature || '';
                document.getElementById('psParentSigDate').value = data.ParentSigDate || today;
                document.getElementById('psTeacherSig').value = data.TeacherSignature || '';
                document.getElementById('psTeacherSigDate').value = data.TeacherSigDate || today;
            }
        } catch (e) { console.error('Failed to load permission slip', e); }

        // Autofill the parent's name from the pre-enrollment record, but only when
        // there is no saved slip yet (a saved ParentName, even blank-on-purpose,
        // is left alone) and the field is still empty. Whoever is actually doing
        // pickup can always type over it — this just saves typing the common case.
        if (!hasSavedSlip && !document.getElementById('psParentName').value) {
            try {
                var pres = await apiFetch('/api/student-parent-name/' + studentId);
                var pdata = await pres.json();
                if (pdata && pdata.parentName && !document.getElementById('psParentName').value) {
                    document.getElementById('psParentName').value = pdata.parentName;
                }
            } catch (e) { /* no name on file — leave blank for staff to type */ }
        }

        document.getElementById('psOverlay').classList.add('open');
        refreshSigPads();
    }

    function closePermissionSlip() {
        document.getElementById('psOverlay').classList.remove('open');
        currentPSStudentId = null;
    }

    async function savePermissionSlip() {
        if (!currentPSStudentId) return;
        var btn = document.getElementById('psSaveBtn');
        btn.disabled = true;
        btn.textContent = 'Saving...';
        var body = {
            parentName: document.getElementById('psParentName').value,
            schoolYear: document.getElementById('psSchoolYear').value,
            signedDate: document.getElementById('psDate').value,
            teacher: document.getElementById('psTeacher').value,
            parentSignature: document.getElementById('psParentSig').value,
            parentSigDate: document.getElementById('psParentSigDate').value,
            teacherSignature: document.getElementById('psTeacherSig').value,
            teacherSigDate: document.getElementById('psTeacherSigDate').value
        };
        try {
            var res = await apiFetch('/api/permission-slip/' + currentPSStudentId, {
                method: 'POST', body: JSON.stringify(body)
            });
            var data = await res.json();
            if (data.success) {
                var t = tracking();
                if (!t[currentPSStudentId]) t[currentPSStudentId] = {};
                t[currentPSStudentId].PermissionSlip = 1;
                ChildForms().mark(currentPSStudentId, 'PermissionSlip', body.signedDate);
                var psStudent = students().find(function (s) { return String(s.Id) === String(currentPSStudentId); });
                var sigProblems = await fileSignedForm(currentPSStudentId, 'PermissionSlip', {
                    formTitle: 'Permission for Developmental Screening',
                    rows: [
                        { label: 'Child', value: psStudent ? psStudent.Last_Name + ', ' + psStudent.First_Name : '' },
                        { label: 'Date of birth', value: psStudent ? (psStudent.Birth_date || '') : '' },
                        { label: 'Parent/Guardian', value: body.parentName },
                        { label: 'School year', value: body.schoolYear },
                        { label: 'Teacher', value: body.teacher },
                        { label: 'Date', value: body.signedDate }
                    ],
                    blocks: [
                        { heading: 'Permission granted', text: 'I give permission for the ASQ-3 '
                            + 'developmental screening and the ASQ:SE-2 social-emotional screening to be '
                            + 'completed for my child during the school year shown above. I understand '
                            + 'that the results will be shared with me, and that a referral for further '
                            + 'evaluation may be recommended if a concern is identified.' }
                    ]
                });
                refreshActiveView();
                if (sigProblems.length) {
                    alert('The permission slip was saved, but the signed copy was not filed:\n\n' + sigProblems.join('\n'));
                }
                document.getElementById('psSavedBadge').style.display = 'inline-flex';
                setTimeout(function () { document.getElementById('psSavedBadge').style.display = 'none'; }, 3000);
            } else {
                alert('Save failed: ' + (data.error || 'Unknown error'));
            }
        } catch (e) {
            alert('Save failed: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.textContent = 'Save Permission Slip';
        }
    }

    // ── Screening Results Shared with Parent (PICC PI10.H) ────────────────────
    var currentRSStudentId = null;

    async function openResultsShared(studentId) {
        currentRSStudentId = studentId;
        var student = students().find(function (s) { return String(s.Id) === String(studentId); });
        if (!student) return;
        var today = new Date().toISOString().split('T')[0];

        document.getElementById('rsModalTitle').textContent = 'Screening Results Shared \u2013 ' + student.First_Name + ' ' + student.Last_Name;
        document.getElementById('rsChildName').textContent = student.First_Name + ' ' + student.Last_Name;
        document.getElementById('rsDOB').textContent = student.Birth_date || '\u2014';
        document.getElementById('rsRoom').textContent = getRoom(student.RoomNumber) || '\u2014';

        // Reset fields.
        ['rsToolUsed','rsToolOther','rsScreeningDate','rsScreenerName','rsResultsSummary',
         'rsSharedWith','rsSharedMethod','rsEvidence','rsParentResponse','rsConcern','rsReferral',
         'rsFollowUp','rsParentSig','rsParentSigDate','rsStaffSig','rsStaffSigDate']
            .forEach(function (id) { var el = document.getElementById(id); if (el) el.value = ''; });
        document.getElementById('rsSharedDate').value = today;
        document.getElementById('rsSavedBadge').style.display = 'none';

        sigPads = {};
        mountSigPad('rsParentSigPad', studentId, 'ScreeningResultsShared', 'parent',
            { label: 'Parent/Guardian signature', printedName: 'rsParentSig', dateField: 'rsParentSigDate' });
        mountSigPad('rsStaffSigPad', studentId, 'ScreeningResultsShared', 'staff',
            { label: 'Staff signature', printedName: 'rsStaffSig', dateField: 'rsStaffSigDate' });

        // Load an existing record so re-opening shows what was captured.
        try {
            var res = await apiFetch(yearQS('/api/pi-doc/screening-results-shared/' + studentId));
            var data = await res.json();
            if (data && data.Id) {
                var set = function (id, v) { var el = document.getElementById(id); if (el && v != null) el.value = v; };
                set('rsToolUsed', data.ToolUsed); set('rsToolOther', data.ToolOther);
                set('rsScreeningDate', data.ScreeningDate); set('rsScreenerName', data.ScreenerName);
                set('rsResultsSummary', data.ResultsSummary); set('rsSharedDate', data.SharedDate);
                set('rsSharedWith', data.SharedWith); set('rsSharedMethod', data.SharedMethod);
                set('rsEvidence', data.EvidenceOfSharing); set('rsParentResponse', data.ParentResponse);
                set('rsConcern', data.ConcernIdentified); set('rsReferral', data.ReferralMade);
                set('rsFollowUp', data.FollowUpNotes);
                set('rsParentSig', data.ParentSignature); set('rsStaffSig', data.StaffSignature);
                set('rsParentSigDate', data.SignedDate); set('rsStaffSigDate', data.SignedDate);
            }
        } catch (e) { console.error('Failed to load results-shared record', e); }

        document.getElementById('rsOverlay').classList.add('open');
        refreshSigPads();
    }

    function closeResultsShared() {
        document.getElementById('rsOverlay').classList.remove('open');
        currentRSStudentId = null;
    }

    async function saveResultsShared() {
        if (!currentRSStudentId) return;
        var btn = document.getElementById('rsSaveBtn');
        btn.disabled = true;
        btn.textContent = 'Saving...';
        var val = function (id) { var el = document.getElementById(id); return el ? el.value : ''; };
        // Field keys must match the server PI_DOC_FORMS['screening-results-shared'] columns.
        var body = {
            year: year(),
            toolUsed: val('rsToolUsed'), toolOther: val('rsToolOther'),
            screeningDate: val('rsScreeningDate'), screenerName: val('rsScreenerName'),
            resultsSummary: val('rsResultsSummary'), sharedDate: val('rsSharedDate'),
            sharedWith: val('rsSharedWith'), sharedMethod: val('rsSharedMethod'),
            evidenceOfSharing: val('rsEvidence'), parentResponse: val('rsParentResponse'),
            concernIdentified: val('rsConcern'), referralMade: val('rsReferral'),
            followUpNotes: val('rsFollowUp'),
            parentSignature: val('rsParentSig'), staffSignature: val('rsStaffSig'),
            signedDate: val('rsStaffSigDate') || val('rsParentSigDate')
        };
        try {
            // 1. Store the structured record (also ticks the ScreeningResultsShared column,
            //    which is what lights the roster pill and the chip via /api/child-forms).
            var res = await apiFetch('/api/pi-doc/screening-results-shared/' + currentRSStudentId, {
                method: 'POST', body: JSON.stringify(body)
            });
            var data = await res.json();
            if (!data.success) { alert('Save failed: ' + (data.error || 'Unknown error')); return; }

            var t = tracking();
            if (!t[currentRSStudentId]) t[currentRSStudentId] = {};
            t[currentRSStudentId].ScreeningResultsShared = 1;
            ChildForms().mark(currentRSStudentId, 'ScreeningResultsShared', body.sharedDate);

            // 2. File the signed PDF into the child's Teacher folder (if signed).
            var st = students().find(function (s) { return String(s.Id) === String(currentRSStudentId); });
            var sigProblems = await fileSignedForm(currentRSStudentId, 'ScreeningResultsShared', {
                formTitle: 'Screening Results Shared with Parent',
                rows: [
                    { label: 'Child', value: st ? st.Last_Name + ', ' + st.First_Name : '' },
                    { label: 'Date of birth', value: st ? (st.Birth_date || '') : '' },
                    { label: 'Tool used', value: body.toolUsed === 'Other' ? body.toolOther : body.toolUsed },
                    { label: 'Date screened', value: body.screeningDate },
                    { label: 'Screener', value: body.screenerName },
                    { label: 'Date shared', value: body.sharedDate },
                    { label: 'Shared with', value: body.sharedWith },
                    { label: 'How shared', value: body.sharedMethod }
                ],
                blocks: [
                    { heading: 'Results summary', text: body.resultsSummary || '\u2014' },
                    { heading: 'Evidence the results were shared', text: body.evidenceOfSharing || '\u2014' },
                    { heading: 'Parent response', text: body.parentResponse || '\u2014' },
                    { heading: 'Follow-up',
                      text: 'Concern identified: ' + (body.concernIdentified || '\u2014')
                          + '\nReferred for further evaluation: ' + (body.referralMade || '\u2014')
                          + (body.followUpNotes ? '\n' + body.followUpNotes : '') }
                ]
            });
            refreshActiveView();
            if (sigProblems.length) {
                alert('The record was saved, but the signed copy was not filed:\n\n' + sigProblems.join('\n'));
            }
            document.getElementById('rsSavedBadge').style.display = 'inline-flex';
            setTimeout(function () { document.getElementById('rsSavedBadge').style.display = 'none'; }, 3000);
        } catch (e) {
            alert('Save failed: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.textContent = 'Save Record';
        }
    }

    function printResultsShared() {
        document.getElementById('rsOverlay').setAttribute('data-printing', '1');
        window.print();
        document.getElementById('rsOverlay').removeAttribute('data-printing');
    }

    // ── PFA Exit Interview (PFA Item 4) ──────────────────────────────────────
    /* End-of-year confirmation that the ASQ/ASE screening results and the final
       Teaching Strategies Gold report card were shared with the parent. A per-child
       signed form: the parent signs (in person on the classroom tablet, or from the
       parent portal) and the teacher signs; filing the signed PDF turns the child's
       Exit Interview pill green. Same shape as Results Shared, minus the structured
       fields — the confirmation text plus the two signatures is the whole form. */
    var currentEIStudentId = null;

    function exitInterviewText(sy) {
        return 'The parent/guardian confirms that Children of Promise has shared the '
            + 'ASQ-3 and ASQ:SE-2 developmental screening results for the ' + (sy || 'school')
            + ' school year, and that they have received a final Teaching Strategies Gold '
            + 'report card for that school year.';
    }

    function openExitInterview(studentId) {
        currentEIStudentId = studentId;
        var student = students().find(function (s) { return String(s.Id) === String(studentId); });
        if (!student) return;
        var today = new Date().toISOString().split('T')[0];
        var sy = year();

        document.getElementById('eiModalTitle').textContent = 'Exit Interview \u2013 ' + student.First_Name + ' ' + student.Last_Name;
        document.getElementById('eiChildName').textContent = student.First_Name + ' ' + student.Last_Name;
        document.getElementById('eiSchoolYear').textContent = sy || '\u2014';
        document.getElementById('eiConfirmText').textContent = exitInterviewText(sy);

        ['eiParentSig', 'eiStaffSig'].forEach(function (id) { var el = document.getElementById(id); if (el) el.value = ''; });
        document.getElementById('eiParentSigDate').value = today;
        document.getElementById('eiStaffSigDate').value = today;
        document.getElementById('eiSavedBadge').style.display = 'none';

        sigPads = {};
        mountSigPad('eiParentSigPad', studentId, 'ExitInterview', 'parent',
            { label: 'Parent/Guardian signature', printedName: 'eiParentSig', dateField: 'eiParentSigDate' });
        mountSigPad('eiStaffSigPad', studentId, 'ExitInterview', 'staff',
            { label: 'Teacher signature', printedName: 'eiStaffSig', dateField: 'eiStaffSigDate' });

        document.getElementById('eiOverlay').classList.add('open');
        refreshSigPads();
    }

    function closeExitInterview() {
        document.getElementById('eiOverlay').classList.remove('open');
        currentEIStudentId = null;
    }

    async function saveExitInterview() {
        if (!currentEIStudentId) return;
        var btn = document.getElementById('eiSaveBtn');
        btn.disabled = true;
        btn.textContent = 'Saving...';
        var sy = year();
        try {
            var st = students().find(function (s) { return String(s.Id) === String(currentEIStudentId); });
            // Filing the signed PDF ticks ExitInterview server-side (child-signed-form),
            // which lights the pill; mark locally so it turns green without a reload.
            var t = tracking();
            if (!t[currentEIStudentId]) t[currentEIStudentId] = {};
            t[currentEIStudentId].ExitInterview = 1;
            ChildForms().mark(currentEIStudentId, 'ExitInterview', new Date().toISOString().split('T')[0]);
            var sigProblems = await fileSignedForm(currentEIStudentId, 'ExitInterview', {
                formTitle: 'PFA Exit Interview Form',
                rows: [
                    { label: 'Child', value: st ? st.Last_Name + ', ' + st.First_Name : '' },
                    { label: 'Date of birth', value: st ? (st.Birth_date || '') : '' },
                    { label: 'School year', value: sy }
                ],
                blocks: [{ heading: 'Exit Interview Confirmation', text: exitInterviewText(sy) }]
            });
            refreshActiveView();
            if (sigProblems.length) {
                // Nothing was signed, or filing failed. Without a signature there is no
                // evidence, so undo the optimistic local tick.
                t[currentEIStudentId].ExitInterview = 0;
                alert(sigProblems.join('\n') || 'Please sign before saving.');
                return;
            }
            document.getElementById('eiSavedBadge').style.display = 'inline-flex';
            setTimeout(function () { document.getElementById('eiSavedBadge').style.display = 'none'; }, 3000);
        } catch (e) {
            alert('Save failed: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.textContent = 'Sign & File Exit Interview';
        }
    }

    function printExitInterview() {
        document.getElementById('eiOverlay').setAttribute('data-printing', '1');
        window.print();
        document.getElementById('eiOverlay').removeAttribute('data-printing');
    }

    // ── Screening (ASQ-3 / ASQ:SE-2) ─────────────────────────────────────────
    var currentScrStudentId = null;
    var currentScrType = '';
    var currentScrPeriod = '';

    async function openScreening(studentId, type, period) {
        currentScrStudentId = studentId;
        currentScrType = type;
        currentScrPeriod = period;
        var student = students().find(function (s) { return String(s.Id) === String(studentId); });
        if (!student) return;

        document.getElementById('scrModalTitle').textContent = type + ' Score Entry \u2013 ' + period + ' of Year';
        document.getElementById('scrChildName').textContent = student.First_Name + ' ' + student.Last_Name;
        document.getElementById('scrDOB').textContent = student.Birth_date || '\u2014';
        document.getElementById('scrAge').textContent = calcAgeMonths(student.Birth_date) || '\u2014';
        document.getElementById('scrType').textContent = type;
        document.getElementById('scrPeriod').textContent = period + ' of Year';

        document.getElementById('scrASQDomains').style.display = type === 'ASQ-3' ? 'block' : 'none';
        document.getElementById('scrASEDomains').style.display = type === 'ASQ:SE-2' ? 'block' : 'none';

        document.getElementById('scrComm').value = '';
        document.getElementById('scrCommStatus').value = 'Above';
        document.getElementById('scrGross').value = '';
        document.getElementById('scrGrossStatus').value = 'Above';
        document.getElementById('scrFine').value = '';
        document.getElementById('scrFineStatus').value = 'Above';
        document.getElementById('scrProblem').value = '';
        document.getElementById('scrProblemStatus').value = 'Above';
        document.getElementById('scrPersonal').value = '';
        document.getElementById('scrPersonalStatus').value = 'Above';
        document.getElementById('scrSETotal').value = '';
        document.getElementById('scrSECutoff').value = '';
        document.getElementById('scrSEResult').value = 'Below';
        // Today's LOCAL date. toISOString() is UTC, which after 6 pm in Illinois is tomorrow.
        (function () { var n = new Date(); document.getElementById('scrDate').value =
            n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0'); })();
        refreshScreeningAge();
        document.getElementById('scrCompletedBy').value = 'Parent';
        document.getElementById('scrInterval').value = '';
        document.getElementById('scrReferral').value = 'No';
        document.getElementById('scrNotes').value = '';
        document.getElementById('scrSavedBadge').style.display = 'none';
        // Clear the printed-name boxes for THIS child. Without this they kept whatever
        // the previous child's modal left in the DOM, so one child's printed name showed
        // up on another's record. mountSigPad below repopulates them from the saved
        // SignedName when this child actually has a signature on file.
        var scrParentSigEl = document.getElementById('scrParentSig'); if (scrParentSigEl) scrParentSigEl.value = '';
        var scrStaffSigEl = document.getElementById('scrStaffSig'); if (scrStaffSigEl) scrStaffSigEl.value = '';

        // The checklist column this screening belongs to (BegASQ / EndASE / …).
        var scrField = screeningField(type, period);

        // Signature pads for the scored summary, same pattern as the other forms.
        sigPads = {};
        mountSigPad('scrParentSigPad', studentId, scrField, 'parent',
            { label: 'Parent/Guardian signature', printedName: 'scrParentSig', dateField: 'scrDate' });
        mountSigPad('scrStaffSigPad', studentId, scrField, 'staff',
            { label: 'Staff signature', printedName: 'scrStaffSig', dateField: 'scrDate' });

        // Reset and reflect the ASQ/ASE upload slot. For a PI child the upload is
        // REQUIRED on every screening: the column turns green only when the ASQ/ASE is
        // uploaded, the scores are entered, and the summary is signed by both parent and
        // staff. For non-PI children the scored summary alone completes it, so the upload
        // is optional. (The old separate "test sheets" upload was retired — this ASQ/ASE
        // IS the single required upload.)
        var childIsPI = String(student.PFA_PI_na || '').trim().toUpperCase() === 'PI';
        var questRequired = childIsPI;
        /* Name the instrument from the FIELD. This modal is shared by the ASQ-3 and the
           ASQ:SE-2, so a hardcoded "ASQ" in these labels is wrong every time the ASE
           opens — which is exactly how an ASE screening ended up asking for the ASQ.
           ChildForms.screeningTool is the one source; screeningNeeds() phrases the chip
           tooltips from it too, so the chip and the modal always agree. */
        var cfTool = ChildForms();
        var qTool = (cfTool && cfTool.screeningTool)
            ? cfTool.screeningTool(scrField)
            : ((scrField === 'BegASQ' || scrField === 'EndASQ') ? 'ASQ' : 'ASE');
        var qSection = document.getElementById('scrQuestSection');
        var qHeading = document.getElementById('scrQuestHeading');
        var qNote = document.getElementById('scrQuestNote');
        var qBtn = document.getElementById('scrQuestBtn');
        if (qHeading) qHeading.textContent = questRequired
            ? 'Upload the ' + qTool + ' (required)'
            : 'Upload the ' + qTool + ' (optional)';
        if (qNote) qNote.textContent = questRequired
            ? 'Upload the completed ' + qTool + ' (PDF or a clear photo). For a PI child '
                + 'this column turns green only when this is uploaded, the scores are entered '
                + 'below, and the summary is signed by both the parent and staff.'
            : 'Optional. The scored summary below completes the screening on its own. You can '
                + 'still attach the completed ' + qTool + ' (PDF or image) to keep it in the '
                + 'child\u2019s folder \u2014 but it is not required.';
        if (qBtn) qBtn.textContent = 'Upload ' + qTool;
        if (qSection) qSection.classList.toggle('scr-quest-required', questRequired);
        var qFile = document.getElementById('scrQuestFile');
        if (qFile) qFile.value = '';
        /* Either kind: the current 'questionnaire' or the retired 'testsheet', so a PDF
           filed before that second slot was removed still shows as on file. */
        var cfReg = ChildForms();
        var existingQ = (cfReg && cfReg.screeningUpload)
            ? cfReg.screeningUpload(studentId, scrField)
            : cfReg.fileFor(studentId, scrField, 'questionnaire');
        setUploadStatus('scrQuestStatus', existingQ
            ? { on: true, name: existingQ.name, relPath: existingQ.relPath }
            : null, questRequired
                ? '\u26a0 Required \u2014 no ' + qTool + ' uploaded yet.'
                : 'Optional \u2014 no ' + qTool + ' uploaded yet.');

        try {
            var res = await apiFetch(yearQS('/api/screening/' + studentId + '?type=' + encodeURIComponent(type) + '&period=' + encodeURIComponent(period)));
            var data = await res.json();
            if (data && data.Id) {
                if (type === 'ASQ-3') {
                    document.getElementById('scrComm').value = data.CommScore || '';
                    document.getElementById('scrCommStatus').value = data.CommStatus || 'Above';
                    document.getElementById('scrGross').value = data.GrossScore || '';
                    document.getElementById('scrGrossStatus').value = data.GrossStatus || 'Above';
                    document.getElementById('scrFine').value = data.FineScore || '';
                    document.getElementById('scrFineStatus').value = data.FineStatus || 'Above';
                    document.getElementById('scrProblem').value = data.ProblemScore || '';
                    document.getElementById('scrProblemStatus').value = data.ProblemStatus || 'Above';
                    document.getElementById('scrPersonal').value = data.PersonalScore || '';
                    document.getElementById('scrPersonalStatus').value = data.PersonalStatus || 'Above';
                } else {
                    document.getElementById('scrSETotal').value = data.SETotal || '';
                    document.getElementById('scrSECutoff').value = data.SECutoff || '';
                    document.getElementById('scrSEResult').value = data.SEResult || 'Below';
                }
                document.getElementById('scrDate').value = data.ScreeningDate || '';
                refreshScreeningAge();   // age on THIS screening's date
                document.getElementById('scrCompletedBy').value = data.CompletedBy || 'Parent';
                document.getElementById('scrInterval').value = data.Interval || '';
                document.getElementById('scrReferral').value = data.ReferralMade || 'No';
                document.getElementById('scrNotes').value = data.Notes || '';
            }
        } catch (e) { console.error('Failed to load screening', e); }

        document.getElementById('scrOverlay').classList.add('open');
        refreshSigPads();
    }

    function closeScreening() {
        document.getElementById('scrOverlay').classList.remove('open');
        currentScrStudentId = null;
    }

    async function saveScreening() {
        if (!currentScrStudentId) return;
        var btn = document.getElementById('scrSaveBtn');
        btn.disabled = true;
        btn.textContent = 'Saving...';
        var body = {
            type: currentScrType,
            period: currentScrPeriod,
            year: year(),
            screeningDate: document.getElementById('scrDate').value,
            completedBy: document.getElementById('scrCompletedBy').value,
            interval: document.getElementById('scrInterval').value,
            referralMade: document.getElementById('scrReferral').value,
            notes: document.getElementById('scrNotes').value
        };
        if (currentScrType === 'ASQ-3') {
            body.commScore = document.getElementById('scrComm').value;
            body.commStatus = document.getElementById('scrCommStatus').value;
            body.grossScore = document.getElementById('scrGross').value;
            body.grossStatus = document.getElementById('scrGrossStatus').value;
            body.fineScore = document.getElementById('scrFine').value;
            body.fineStatus = document.getElementById('scrFineStatus').value;
            body.problemScore = document.getElementById('scrProblem').value;
            body.problemStatus = document.getElementById('scrProblemStatus').value;
            body.personalScore = document.getElementById('scrPersonal').value;
            body.personalStatus = document.getElementById('scrPersonalStatus').value;
        } else {
            body.seTotal = document.getElementById('scrSETotal').value;
            body.seCutoff = document.getElementById('scrSECutoff').value;
            body.seResult = document.getElementById('scrSEResult').value;
        }
        try {
            var res = await apiFetch('/api/screening/' + currentScrStudentId, {
                method: 'POST', body: JSON.stringify(body)
            });
            var data = await res.json();
            if (data.success) {
                var fieldName = '';
                if (currentScrType === 'ASQ-3' && currentScrPeriod === 'Beginning') fieldName = 'BegASQ';
                else if (currentScrType === 'ASQ-3' && currentScrPeriod === 'End') fieldName = 'EndASQ';
                else if (currentScrType === 'ASQ:SE-2' && currentScrPeriod === 'Beginning') fieldName = 'BegASE';
                else if (currentScrType === 'ASQ:SE-2' && currentScrPeriod === 'End') fieldName = 'EndASE';
                var t = tracking();
                if (fieldName) {
                    if (!t[currentScrStudentId]) t[currentScrStudentId] = {};
                    t[currentScrStudentId][fieldName] = 1;
                    ChildForms().mark(currentScrStudentId, fieldName, body.screeningDate);
                }
                var scr = screening();
                if (!scr[currentScrStudentId]) scr[currentScrStudentId] = {};
                scr[currentScrStudentId][currentScrType + '|' + currentScrPeriod] = {
                    StudentId: String(currentScrStudentId),
                    ScreeningType: currentScrType,
                    Period: currentScrPeriod,
                    ScreeningDate: body.screeningDate,
                    ReferralMade: body.referralMade,
                    Flag: computeScreeningFlag(currentScrType, body)
                };

                /* File/refresh the scored-summary PDF. The `true` means: when EDITING an
                   already-signed screening (Option A), re-file it with the corrected
                   scores and the server reuses the existing signature, so the filed PDF
                   never lags the record. A never-signed screening has nothing to refile,
                   which fileSignedForm treats as a quiet no-op. */
                var sigProblems = await fileSignedForm(currentScrStudentId, fieldName,
                    buildScreeningContent(body), true);
                if (sigProblems.length) {
                    alert('The scores were saved, but the signed copy was not filed:\n\n'
                        + sigProblems.join('\n'));
                }

                refreshActiveView();
                document.getElementById('scrSavedBadge').style.display = 'inline-flex';
                setTimeout(function () { document.getElementById('scrSavedBadge').style.display = 'none'; }, 3000);
            } else {
                alert('Save failed: ' + (data.error || 'Unknown error'));
            }
        } catch (e) {
            alert('Save failed: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.textContent = 'Save Screening';
        }
    }

    /* The scored summary, as label/value rows for the filed PDF. Reads the live
       fields so it matches exactly what the teacher entered and signed. */
    function buildScreeningContent(body) {
        var student = students().find(function (s) { return String(s.Id) === String(currentScrStudentId); });
        var rows = [
            { label: 'Child', value: student ? student.First_Name + ' ' + student.Last_Name : '' },
            { label: 'Screening', value: currentScrType + ' \u2014 ' + currentScrPeriod + ' of year' },
            { label: 'Date administered', value: body.screeningDate || '' },
            { label: 'Completed by', value: body.completedBy || '' },
            { label: 'Questionnaire interval', value: body.interval || '' }
        ];
        if (currentScrType === 'ASQ-3') {
            rows.push({ label: 'Communication', value: (body.commScore || '\u2014') + '  (' + body.commStatus + ')' });
            rows.push({ label: 'Gross motor', value: (body.grossScore || '\u2014') + '  (' + body.grossStatus + ')' });
            rows.push({ label: 'Fine motor', value: (body.fineScore || '\u2014') + '  (' + body.fineStatus + ')' });
            rows.push({ label: 'Problem solving', value: (body.problemScore || '\u2014') + '  (' + body.problemStatus + ')' });
            rows.push({ label: 'Personal-social', value: (body.personalScore || '\u2014') + '  (' + body.personalStatus + ')' });
        } else {
            rows.push({ label: 'Total score', value: body.seTotal || '\u2014' });
            rows.push({ label: 'Cutoff', value: body.seCutoff || '\u2014' });
            rows.push({ label: 'Result', value: body.seResult || '' });
        }
        rows.push({ label: 'Referral made', value: body.referralMade || 'No' });
        var blocks = body.notes ? [{ heading: 'Notes / Follow-up', text: body.notes }] : [];
        return {
            formTitle: currentScrType + ' ' + currentScrPeriod + '-of-Year Scored Summary',
            rows: rows, blocks: blocks
        };
    }

    /* Attach the parent's completed ASQ/ASE questionnaire for the screening currently
       open. REQUIRED for a PI child — their column stays amber until it is uploaded,
       the scores are entered and both signatures are on the summary. OPTIONAL for a
       non-PI child, whose scored summary alone completes the screening. */
    async function uploadScreeningQuestionnaire() {
        if (!currentScrStudentId) return;
        var field = screeningField(currentScrType, currentScrPeriod);
        var input = document.getElementById('scrQuestFile');
        var statusEl = document.getElementById('scrQuestStatus');
        if (!input || !input.files || !input.files.length) {
            if (statusEl) { statusEl.textContent = 'Choose a file first.'; statusEl.style.color = '#b91c1c'; }
            return;
        }
        var file = input.files[0];
        if (file.size > 15 * 1024 * 1024) {
            if (statusEl) { statusEl.textContent = 'That is over 15 MB. A PDF scan is usually much smaller.'; statusEl.style.color = '#b91c1c'; }
            return;
        }
        var btn = document.getElementById('scrQuestBtn');
        var btnLabel = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = 'Uploading\u2026'; }
        if (statusEl) { statusEl.textContent = 'Uploading\u2026'; statusEl.style.color = '#64748b'; }
        try {
            var d = await uploadChildFile(currentScrStudentId, field, 'questionnaire', file);
            ChildForms().markFile(currentScrStudentId, field, 'questionnaire', d.relPath, d.name);
            setUploadStatus('scrQuestStatus', { on: true, name: d.name, relPath: d.relPath }, '');
            refreshActiveView();
        } catch (e) {
            if (statusEl) { statusEl.textContent = '\u26a0 ' + e.message; statusEl.style.color = '#b91c1c'; }
        } finally {
            /* Restore the label we were given, not a retyped one: openScreening already
               set it to "Upload ASQ" or "Upload ASE" from the field, and hardcoding
               either here would rename the button mid-session on one of the two. */
            if (btn) { btn.disabled = false; btn.textContent = btnLabel; }
        }
    }

    function printScreening() {
        document.getElementById('scrOverlay').setAttribute('data-printing', '1');
        window.print();
        document.getElementById('scrOverlay').removeAttribute('data-printing');
    }

    // ── Report card uploads (Mid-Year / End-Year) ─────────────────────────────
    var currentRCStudentId = null;
    var currentRCField = null;
    // Term names, not the historical field names. See ChildForms.REPORT_CARDS.
    var RC_LABELS = {
        FallReport: 'Fall Report Card',
        MidYearReport: 'Winter Report Card',
        EndYearReport: 'Spring Report Card'
    };

    function openReportUpload(studentId, field) {
        currentRCStudentId = studentId;
        currentRCField = field;
        var student = students().find(function (s) { return String(s.Id) === String(studentId); });
        var label = RC_LABELS[field] || 'Report Card';
        document.getElementById('rcModalTitle').textContent = label;
        document.getElementById('rcWhich').textContent = label;
        document.getElementById('rcChildName').textContent =
            student ? student.First_Name + ' ' + student.Last_Name : '';
        var f = document.getElementById('rcFile');
        if (f) f.value = '';
        var existing = ChildForms().fileFor(studentId, field, 'report');
        setUploadStatus('rcStatus', existing
            ? { on: true, name: existing.name, relPath: existing.relPath }
            : null, 'No report card on file yet.');
        document.getElementById('rcOverlay').classList.add('open');
    }

    function closeReportUpload() {
        document.getElementById('rcOverlay').classList.remove('open');
        currentRCStudentId = null;
        currentRCField = null;
    }

    async function uploadReportCard() {
        if (!currentRCStudentId || !currentRCField) return;
        var input = document.getElementById('rcFile');
        var statusEl = document.getElementById('rcStatus');
        if (!input || !input.files || !input.files.length) {
            if (statusEl) { statusEl.textContent = 'Choose a file first.'; statusEl.style.color = '#b91c1c'; }
            return;
        }
        var file = input.files[0];
        if (file.size > 15 * 1024 * 1024) {
            if (statusEl) { statusEl.textContent = 'That is over 15 MB. A PDF is usually much smaller.'; statusEl.style.color = '#b91c1c'; }
            return;
        }
        var btn = document.getElementById('rcBtn');
        if (btn) { btn.disabled = true; btn.textContent = 'Uploading\u2026'; }
        if (statusEl) { statusEl.textContent = 'Uploading\u2026'; statusEl.style.color = '#64748b'; }
        try {
            var d = await uploadChildFile(currentRCStudentId, currentRCField, 'report', file);
            ChildForms().markFile(currentRCStudentId, currentRCField, 'report', d.relPath, d.name);
            // A report-card upload ticks the column server-side; mirror that locally.
            var t = tracking();
            if (!t[currentRCStudentId]) t[currentRCStudentId] = {};
            t[currentRCStudentId][currentRCField] = 1;
            setUploadStatus('rcStatus', { on: true, name: d.name, relPath: d.relPath }, '');
            refreshActiveView();
        } catch (e) {
            if (statusEl) { statusEl.textContent = '\u26a0 ' + e.message; statusEl.style.color = '#b91c1c'; }
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = 'Upload report card'; }
        }
    }

    // ── Print All (one job, one form per page) ────────────────────────────────
    function serializeModalForPrint(modalEl) {
        var clone = modalEl.cloneNode(true);
        clone.querySelectorAll('.pi-modal-footer, .pi-close').forEach(function (el) { el.remove(); });
        var liveControls = modalEl.querySelectorAll('input, textarea, select');
        var cloneControls = clone.querySelectorAll('input, textarea, select');
        cloneControls.forEach(function (cEl, i) {
            var live = liveControls[i];
            var val = '';
            if (live) {
                if (live.tagName === 'SELECT') {
                    val = live.options[live.selectedIndex] ? live.options[live.selectedIndex].text : '';
                    if (!live.value) val = '';
                } else if (live.type === 'checkbox' || live.type === 'radio') {
                    val = live.checked ? '\u2611' : '\u2610';
                } else {
                    val = live.value || '';
                }
            }
            var span = document.createElement('span');
            span.className = 'print-value';
            span.textContent = val;
            cEl.replaceWith(span);
        });
        return clone.outerHTML;
    }

    async function printAllForColumn(field) {
        // Scope follows the caller. The classroom host provides classroomRoster();
        // the ISBE roster host provides the active program instead.
        var roster;
        var custom = rosterForPrint();
        if (custom) {
            roster = custom;
        } else {
            var prog = activeProgram();
            roster = students().filter(function (s) {
                return s.PFA_PI_na === prog && (s.Active === 'Yes' || s.Active === 'YES');
            }).sort(sortByRoomThenName);
        }
        var t = tracking();
        var unchecked = roster.filter(function (s) { return !(t[s.Id] || {})[field]; });
        if (!unchecked.length) { alert('All forms in this column are already completed!'); return; }

        var count = unchecked.length;
        if (!confirm('This will build a single print preview with ' + count + ' form(s) \u2014 one per page \u2014 for all unchecked students in this column.\n\nContinue?')) return;

        var openFn, overlayId, closeFn;
        if (field === 'PermissionSlip') {
            openFn = function (id) { return openPermissionSlip(id); }; overlayId = 'psOverlay'; closeFn = closePermissionSlip;
        } else if (field === 'ParentInterview') {
            openFn = function (id) { return openInterview(id); }; overlayId = 'piOverlay'; closeFn = closeInterview;
        } else if (field === 'BegASQ' || field === 'EndASQ') {
            var period1 = field === 'BegASQ' ? 'Beginning' : 'End';
            openFn = function (id) { return openScreening(id, 'ASQ-3', period1); }; overlayId = 'scrOverlay'; closeFn = closeScreening;
        } else if (field === 'BegASE' || field === 'EndASE') {
            var period2 = field === 'BegASE' ? 'Beginning' : 'End';
            openFn = function (id) { return openScreening(id, 'ASQ:SE-2', period2); }; overlayId = 'scrOverlay'; closeFn = closeScreening;
        } else {
            alert('This column does not support Print All.');
            return;
        }

        var overlay = document.getElementById(overlayId);
        var modalEl = overlay.querySelector('.pi-modal');
        var pages = [];
        for (var i = 0; i < unchecked.length; i++) {
            await openFn(unchecked[i].Id);
            pages.push(serializeModalForPrint(modalEl));
        }
        closeFn();

        var container = document.getElementById('printAllContainer');
        container.innerHTML = pages.map(function (html) { return '<div class="print-page">' + html + '</div>'; }).join('');
        container.setAttribute('data-printing', '1');
        window.print();
        container.removeAttribute('data-printing');
        container.innerHTML = '';
    }

    // ── Markup + CSS injection ────────────────────────────────────────────────
    // Both host pages get identical modals and styles from here, so neither HTML
    // file carries its own copy. If a page already defines #piOverlay (isbe.html
    // still ships the markup inline for now), injection is skipped so we never
    // duplicate the ids.
    var MODAL_HTML = [
        /* The Parent Interview modal renders the WHOLE state form from PI_INTERVIEW_SCHEMA
           (pi-interview-schema.js) into #piFormSections, so this page, the ISBE PI admin
           roster and the parent portal all show the identical, pre-filled, signable form.
           Kept byte-for-byte in step with the inline copy in isbe.html. */
        '<div class="pi-overlay" id="piOverlay"><div class="pi-modal">',
        '<div class="pi-modal-header"><h3 id="piModalTitle">Parent Interview Form</h3>',
        '<button class="pi-close" onclick="CofpForms.closeInterview()" aria-label="Close">&times;</button></div>',
        '<div class="pi-modal-body">',
        // Attach a signed/scanned paper form the family completed by hand.
        '<div class="pi-section" id="piScanSection"><h4>Signed / Scanned Form on File</h4>',
        '<div class="doc-note">For a paper Parent Interview Form the family filled out and signed, attach the scan (PDF or a clear photo). It is filed in the child&rsquo;s folder and marks the Parent Interview column complete &mdash; no need to re-type the fields below.</div>',
        '<div class="cls-upload-row"><input type="file" id="piScanFile" accept=".pdf,.jpg,.jpeg,.png">',
        '<button type="button" class="pi-btn pi-btn-primary" id="piScanBtn" onclick="CofpForms.uploadInterviewScan()">Upload signed form</button>',
        '<span id="piScanStatus" class="cls-upload-status"></span></div></div>',
        // Read-only child header.
        '<div class="pi-section"><h4>Child Information</h4><div class="pi-grid three">',
        '<div class="pi-field"><label>Child Name</label><div class="pi-value" id="piChildName"></div></div>',
        '<div class="pi-field"><label>Date of Birth</label><div class="pi-value" id="piDOB"></div></div>',
        '<div class="pi-field"><label>Classroom</label><div class="pi-value" id="piRoom"></div></div></div>',
        '<div class="doc-note" id="piPrefillNote" style="margin-top:12px;display:none;">Some fields below are pre-filled from this family&rsquo;s pre-enrollment and enrollment record. Review each one with the family and correct anything that has changed &mdash; what you save here is the record.</div></div>',
        // The whole state Parent Interview Form, rendered from the schema.
        '<div id="piFormSections"></div>',
        // PICC PI5.L / PI5.M live on the form itself and may not be left blank.
        '<div class="pi-section"><h4>Language &amp; Translation</h4>',
        '<div class="doc-note">PICC PI5.L requires the preferred language to be identified here, and PI5.M requires the translator arrangements to be recorded. Neither may be left blank &mdash; if no translator was needed, say so.</div>',
        '<div class="pi-grid"><div class="pi-field"><label>Preferred Language</label><input type="text" id="piPreferredLanguage" placeholder="e.g. English, Spanish"></div>',
        '<div class="pi-field"><label>Translator Needed for the Interview</label><select id="piTranslatorNeeded"><option value="">&mdash; select &mdash;</option><option value="No">No &ndash; interview conducted in the family\'s preferred language</option><option value="Yes">Yes</option></select></div>',
        '<div class="pi-field pi-full"><label>Translator Arrangements / Accommodations Provided</label><textarea id="piTranslatorArrangements" placeholder="Who translated and how it was arranged, or state that none was needed and why."></textarea></div></div></div>',
        '<div class="pi-section"><h4>Signatures</h4><div class="pi-grid">',
        '<div class="pi-field pi-full"><label>Parent/Guardian Signature</label><div id="piParentSigPad"></div><div style="display:flex;gap:10px;margin-top:7px;"><input type="text" id="piParentSig" placeholder="Printed name" style="flex:2;"><input type="date" id="piDate" style="flex:1;" title="Interview date"></div></div>',
        '<div class="pi-field pi-full"><label>Staff Signature</label><div id="piStaffSigPad"></div><input type="text" id="piStaffSig" placeholder="Printed name" style="margin-top:7px;"></div></div></div>',
        '</div>',
        '<div class="pi-modal-footer"><span class="pi-saved-badge" id="piSavedBadge" style="display:none;">&#10003; Saved</span>',
        '<button class="pi-btn pi-btn-secondary" onclick="CofpForms.printInterview()">&#x1F5A8;&#xFE0F; Print</button>',
        '<button class="pi-btn pi-btn-primary" id="piSaveBtn" onclick="CofpForms.saveInterview()">Save Interview</button></div>',
        '</div></div>',

        '<div class="pi-overlay" id="psOverlay"><div class="pi-modal">',
        '<div class="pi-modal-header"><h3 id="psModalTitle">Permission Slip</h3>',
        '<button class="pi-close" onclick="CofpForms.closePermissionSlip()" aria-label="Close">&times;</button></div>',
        '<div class="pi-modal-body">',
        '<div class="pi-section" style="text-align:center;padding:4px 0 10px;"><h4 style="font-size:1.1rem;font-weight:800;color:#1e3a8a;text-transform:none;letter-spacing:0;border:none;padding:0;margin:0 0 4px;">Children of Promise</h4><div style="font-size:0.95rem;font-weight:700;color:#374151;">Permission to perform screenings</div></div>',
        '<div class="pi-section"><div class="pi-consent">',
        '<div style="font-size:0.92rem;color:#374151;">I, <input type="text" id="psParentName" class="pi-inline" placeholder="parent name"> consent to <input type="text" id="psTeacher" class="pi-inline pi-inline-italic" placeholder="teacher"> conducting screenings on my child for the <input type="text" id="psSchoolYear" class="pi-inline pi-inline-sm" placeholder="year"> school year using Ages and Stages ASQ and ASE screening instruments.</div>',
        '<p style="font-size:0.86rem;line-height:1.5;color:#4b5563;margin:12px 0 0;">Screenings will be performed at the beginning and end of the school year.</p>',
        '<p style="font-size:0.86rem;line-height:1.5;color:#4b5563;margin:8px 0 0;">Results of the screenings will be shared with the parents along with Teaching Strategies report cards at the middle and end of the school year.</p>',
        '</div></div>',
        '<div class="pi-section" style="margin-top:14px;"><h4>Form Details</h4><div class="pi-grid">',
        '<div class="pi-field"><label>Date Signed</label><input type="date" id="psDate"></div></div></div>',
        /* Side by side, not stacked full-width: the parent and teacher signatures are
           two independent people signing, with nothing that needs to line up between
           them. Stacked, the two 110px signature pads plus their printed-name rows
           push the modal well past a laptop screen's height, forcing an inner scroll
           the moment the modal opens. Side by side halves that section's height. */
        '<div class="pi-section" style="margin-top:20px;"><h4>Signatures</h4><div class="pi-grid">',
        '<div class="pi-field"><label>Parent/Guardian Signature</label><div id="psParentSigPad"></div><div style="display:flex;gap:10px;margin-top:7px;"><input type="text" id="psParentSig" placeholder="Printed name" style="flex:2;"><input type="date" id="psParentSigDate" style="flex:1;" title="Date signed"></div></div>',
        '<div class="pi-field"><label>Teacher Signature</label><div id="psTeacherSigPad"></div><div style="display:flex;gap:10px;margin-top:7px;"><input type="text" id="psTeacherSig" placeholder="Printed name" style="flex:2;"><input type="date" id="psTeacherSigDate" style="flex:1;" title="Date signed"></div></div></div></div>',
        '</div>',
        /* No Print button: this form is sign-and-save only, on screen — no paper
           copy is expected, so nothing to print. */
        '<div class="pi-modal-footer"><span class="pi-saved-badge" id="psSavedBadge" style="display:none;">&#10003; Saved</span>',
        '<button class="pi-btn pi-btn-primary" id="psSaveBtn" onclick="CofpForms.savePermissionSlip()">Save Permission Slip</button></div>',
        '</div></div>',

        // ── Screening Results Shared (PICC PI10.H) ──
        '<div class="pi-overlay" id="rsOverlay"><div class="pi-modal">',
        '<div class="pi-modal-header"><h3 id="rsModalTitle">Screening Results Shared with Parent</h3>',
        '<button class="pi-close" onclick="CofpForms.closeResultsShared()" aria-label="Close">&times;</button></div>',
        '<div class="pi-modal-body">',
        '<div class="pi-section"><h4>Child</h4><div class="pi-grid three">',
        '<div class="pi-field"><label>Child Name</label><div class="pi-value" id="rsChildName"></div></div>',
        '<div class="pi-field"><label>Date of Birth</label><div class="pi-value" id="rsDOB"></div></div>',
        '<div class="pi-field"><label>Classroom</label><div class="pi-value" id="rsRoom"></div></div></div></div>',
        '<div class="pi-section"><h4>Screening</h4><div class="pi-grid">',
        '<div class="pi-field"><label>Research-Based Tool Used</label><select id="rsToolUsed"><option value="">Select</option><option>ASQ-3</option><option>ASQ:SE-2</option><option>ASQ-3 + ASQ:SE-2</option><option value="Other">Other</option></select></div>',
        '<div class="pi-field"><label>If Other, name the tool</label><input type="text" id="rsToolOther"></div>',
        '<div class="pi-field"><label>Date Child Was Screened</label><input type="date" id="rsScreeningDate"></div>',
        '<div class="pi-field"><label>Name of Screener (staff)</label><input type="text" id="rsScreenerName"></div>',
        '<div class="pi-field pi-full"><label>Results Summary</label><textarea id="rsResultsSummary" placeholder="Domains screened and the outcome in each."></textarea></div></div></div>',
        '<div class="pi-section"><h4>Sharing with Parent</h4><div class="pi-grid">',
        '<div class="pi-field"><label>Date Results Were Shared</label><input type="date" id="rsSharedDate"></div>',
        '<div class="pi-field"><label>Shared With (parent/guardian name)</label><input type="text" id="rsSharedWith"></div>',
        '<div class="pi-field"><label>How Results Were Shared</label><select id="rsSharedMethod"><option value="">Select</option><option>In person with report card</option><option>Conference</option><option>Phone</option><option>Sent home</option><option>Email</option><option value="Other">Other</option></select></div>',
        '<div class="pi-field pi-full"><label>Evidence the Results Were Shared</label><textarea id="rsEvidence" placeholder="What was given to or discussed with the parent, and any copy retained in the file."></textarea></div>',
        '<div class="pi-field pi-full"><label>Parent Questions or Response</label><textarea id="rsParentResponse"></textarea></div></div></div>',
        '<div class="pi-section"><h4>Follow-Up</h4>',
        '<div class="doc-note">PI10.I requires a referral for further evaluation when a screening identifies a concern. Record the referral itself on the Referral form.</div>',
        '<div class="pi-grid">',
        '<div class="pi-field"><label>Screening Identified a Concern</label><select id="rsConcern"><option value="">Select</option><option>No</option><option>Yes</option></select></div>',
        '<div class="pi-field"><label>Referred for Further Evaluation</label><select id="rsReferral"><option value="">Select</option><option>N/A</option><option>No</option><option>Yes</option></select></div>',
        '<div class="pi-field pi-full"><label>Follow-Up Notes</label><textarea id="rsFollowUp"></textarea></div></div></div>',
        '<div class="pi-section"><h4>Signatures</h4>',
        '<div class="doc-note">Sign here when the results are shared. Signing files a PDF of this record into the child\u2019s folder; re-signing files a fresh copy and keeps the old one.</div>',
        '<div class="pi-grid">',
        '<div class="pi-field"><label>Parent/Guardian Signature</label><div id="rsParentSigPad"></div><div style="display:flex;gap:10px;margin-top:7px;"><input type="text" id="rsParentSig" placeholder="Printed name" style="flex:2;"><input type="date" id="rsParentSigDate" style="flex:1;" title="Date signed"></div></div>',
        '<div class="pi-field"><label>Staff Signature</label><div id="rsStaffSigPad"></div><div style="display:flex;gap:10px;margin-top:7px;"><input type="text" id="rsStaffSig" placeholder="Printed name" style="flex:2;"><input type="date" id="rsStaffSigDate" style="flex:1;" title="Date signed"></div></div></div></div>',
        '</div>',
        '<div class="pi-modal-footer"><span class="pi-saved-badge" id="rsSavedBadge" style="display:none;">&#10003; Saved</span>',
        '<button class="pi-btn pi-btn-secondary" onclick="CofpForms.printResultsShared()">&#x1F5A8;&#xFE0F; Print</button>',
        '<button class="pi-btn pi-btn-primary" id="rsSaveBtn" onclick="CofpForms.saveResultsShared()">Save Record</button></div>',
        '</div></div>',

        // ── PFA Exit Interview (PFA Item 4) — end-of-year, per child ──
        '<div class="pi-overlay" id="eiOverlay"><div class="pi-modal">',
        '<div class="pi-modal-header"><h3 id="eiModalTitle">Exit Interview</h3>',
        '<button class="pi-close" onclick="CofpForms.closeExitInterview()" aria-label="Close">&times;</button></div>',
        '<div class="pi-modal-body">',
        '<div class="pi-section"><h4>Children of Promise PFA \u2014 Exit Interview</h4>',
        '<div class="pi-grid"><div class="pi-field"><label>Child</label><div class="pi-value" id="eiChildName"></div></div>',
        '<div class="pi-field"><label>School Year</label><div class="pi-value" id="eiSchoolYear"></div></div></div>',
        '<p class="pi-value" id="eiConfirmText" style="margin-top:12px;line-height:1.6;white-space:normal;background:none;padding:0;"></p></div>',
        '<div class="pi-section"><h4>Signatures</h4>',
        '<div class="doc-note">Hand the screen to the parent to sign, then sign as the teacher. Signing files the exit interview into the child\u2019s folder and marks it complete for the year. It can also be signed by the parent from the Parent Portal.</div>',
        '<div class="pi-grid">',
        '<div class="pi-field"><label>Parent/Guardian Signature</label><div id="eiParentSigPad"></div><div style="display:flex;gap:10px;margin-top:7px;"><input type="text" id="eiParentSig" placeholder="Printed name" style="flex:2;"><input type="date" id="eiParentSigDate" style="flex:1;" title="Date signed"></div></div>',
        '<div class="pi-field"><label>Teacher Signature</label><div id="eiStaffSigPad"></div><div style="display:flex;gap:10px;margin-top:7px;"><input type="text" id="eiStaffSig" placeholder="Printed name" style="flex:2;"><input type="date" id="eiStaffSigDate" style="flex:1;" title="Date signed"></div></div></div></div>',
        '</div>',
        '<div class="pi-modal-footer"><span class="pi-saved-badge" id="eiSavedBadge" style="display:none;">&#10003; Saved</span>',
        '<button class="pi-btn pi-btn-secondary" onclick="CofpForms.printExitInterview()">&#x1F5A8;&#xFE0F; Print</button>',
        '<button class="pi-btn pi-btn-primary" id="eiSaveBtn" onclick="CofpForms.saveExitInterview()">Sign &amp; File Exit Interview</button></div>',
        '</div></div>',

        '<div class="pi-overlay" id="scrOverlay"><div class="pi-modal">',
        '<div class="pi-modal-header"><h3 id="scrModalTitle">Screening Score Entry</h3>',
        '<button class="pi-close" onclick="CofpForms.closeScreening()" aria-label="Close">&times;</button></div>',
        '<div class="pi-modal-body">',
        // The parent-completed questionnaire is the FIRST thing in the modal — the first
        // thing a teacher should see — so the required upload is impossible to miss and
        // comes before the student info and the scores. For a PI child it is REQUIRED
        // (openScreening relabels it and the .scr-quest-required class gives it a bright
        // amber callout); the heading/note here are the defaults it overrides.
        /* Defaults say "ASQ / ASE" rather than picking one. openScreening always
           replaces all three with the right instrument, but if it ever does not, a
           generic label is merely vague — naming one tool would be actively wrong on
           the other screening. */
        '<div class="pi-section" id="scrQuestSection"><h4 id="scrQuestHeading">Upload the ASQ / ASE</h4>',
        '<div class="doc-note" id="scrQuestNote">Upload the completed ASQ / ASE (PDF or a clear photo). For a PI child the column turns green only when this is uploaded, the scores are entered below, and the summary is signed by both the parent and staff.</div>',
        '<div class="cls-upload-row"><input type="file" id="scrQuestFile" accept=".pdf,.jpg,.jpeg,.png">',
        '<button type="button" class="pi-btn pi-btn-secondary" id="scrQuestBtn" onclick="CofpForms.uploadScreeningQuestionnaire()">Upload ASQ / ASE</button>',
        '<span id="scrQuestStatus" class="cls-upload-status"></span></div></div>',
        '<div class="pi-section"><h4>Student &amp; Screening Info</h4><div class="pi-grid three">',
        '<div class="pi-field"><label>Child Name</label><div class="pi-value" id="scrChildName"></div></div>',
        '<div class="pi-field"><label>Date of Birth</label><div class="pi-value" id="scrDOB"></div></div>',
        '<div class="pi-field"><label>Age at Screening</label><div class="pi-value" id="scrAge"></div></div></div>',
        '<div class="pi-grid" style="margin-top:10px;"><div class="pi-field"><label>Screening Type</label><div class="pi-value" id="scrType"></div></div>',
        '<div class="pi-field"><label>Period</label><div class="pi-value" id="scrPeriod"></div></div></div></div>',
        '<div class="pi-section" id="scrASQDomains"><h4>ASQ-3 Domain Scores</h4>',
        '<p style="font-size:0.72rem;color:#6b7280;margin-bottom:10px;">Enter the score for each domain (0-60). Mark cutoff status based on the scoring guide for the child\'s age interval.</p>',
        '<div class="pi-grid">',
        '<div class="pi-field"><label>Communication</label><input type="number" id="scrComm" min="0" max="60" placeholder="0-60"></div>',
        '<div class="pi-field"><label>Comm. Status</label><select id="scrCommStatus"><option value="Above">Above Cutoff</option><option value="Monitor">Monitoring Zone</option><option value="Below">Below Cutoff</option></select></div>',
        '<div class="pi-field"><label>Gross Motor</label><input type="number" id="scrGross" min="0" max="60" placeholder="0-60"></div>',
        '<div class="pi-field"><label>Gross Motor Status</label><select id="scrGrossStatus"><option value="Above">Above Cutoff</option><option value="Monitor">Monitoring Zone</option><option value="Below">Below Cutoff</option></select></div>',
        '<div class="pi-field"><label>Fine Motor</label><input type="number" id="scrFine" min="0" max="60" placeholder="0-60"></div>',
        '<div class="pi-field"><label>Fine Motor Status</label><select id="scrFineStatus"><option value="Above">Above Cutoff</option><option value="Monitor">Monitoring Zone</option><option value="Below">Below Cutoff</option></select></div>',
        '<div class="pi-field"><label>Problem Solving</label><input type="number" id="scrProblem" min="0" max="60" placeholder="0-60"></div>',
        '<div class="pi-field"><label>Problem Solving Status</label><select id="scrProblemStatus"><option value="Above">Above Cutoff</option><option value="Monitor">Monitoring Zone</option><option value="Below">Below Cutoff</option></select></div>',
        '<div class="pi-field"><label>Personal-Social</label><input type="number" id="scrPersonal" min="0" max="60" placeholder="0-60"></div>',
        '<div class="pi-field"><label>Personal-Social Status</label><select id="scrPersonalStatus"><option value="Above">Above Cutoff</option><option value="Monitor">Monitoring Zone</option><option value="Below">Below Cutoff</option></select></div></div></div>',
        '<div class="pi-section" id="scrASEDomains" style="display:none;"><h4>ASQ:SE-2 Score</h4>',
        '<p style="font-size:0.72rem;color:#6b7280;margin-bottom:10px;">Enter the total score and cutoff comparison for the child\'s age interval.</p>',
        '<div class="pi-grid"><div class="pi-field"><label>Total Score</label><input type="number" id="scrSETotal" min="0" max="999" placeholder="Total score"></div>',
        '<div class="pi-field"><label>Cutoff for Age Interval</label><input type="number" id="scrSECutoff" min="0" max="999" placeholder="Cutoff value"></div>',
        '<div class="pi-field"><label>Result</label><select id="scrSEResult"><option value="Below">Below Cutoff (typical)</option><option value="Monitor">Monitoring Zone</option><option value="Above">Above Cutoff (concern)</option></select></div></div></div>',
        '<div class="pi-section"><h4>Details</h4><div class="pi-grid">',
        '<div class="pi-field"><label>Date Administered</label><input type="date" id="scrDate" oninput="CofpForms.refreshScreeningAge()" onchange="CofpForms.refreshScreeningAge()"></div>',
        '<div class="pi-field"><label>Completed By</label><select id="scrCompletedBy"><option value="Parent">Parent</option><option value="Teacher">Teacher</option><option value="Both">Parent + Teacher</option></select></div>',
        '<div class="pi-field"><label>Questionnaire Interval</label><input type="text" id="scrInterval" placeholder="e.g. 36 month, 48 month"></div>',
        '<div class="pi-field"><label>Referral Made?</label><select id="scrReferral"><option value="No">No</option><option value="Yes">Yes</option></select></div>',
        '<div class="pi-field pi-full"><label>Notes / Follow-up</label><textarea id="scrNotes" placeholder="Any concerns, referral details, follow-up actions..."></textarea></div></div></div>',
        '<div class="pi-section"><h4>Signatures</h4>',
        '<div class="doc-note">Sign the scored summary here. Signing files a PDF of the scores into the child\u2019s folder; re-signing files a fresh copy and keeps the old one.</div>',
        '<div class="pi-grid">',
        '<div class="pi-field"><label>Parent/Guardian Signature</label><div id="scrParentSigPad"></div><input type="text" id="scrParentSig" placeholder="Printed name" style="margin-top:7px;"></div>',
        '<div class="pi-field"><label>Staff Signature</label><div id="scrStaffSigPad"></div><input type="text" id="scrStaffSig" placeholder="Printed name" style="margin-top:7px;"></div></div></div>',
        '</div>',
        '<div class="pi-modal-footer"><span class="pi-saved-badge" id="scrSavedBadge" style="display:none;">&#10003; Saved</span>',
        '<button class="pi-btn pi-btn-secondary" onclick="CofpForms.printScreening()">&#x1F5A8;&#xFE0F; Print</button>',
        '<button class="pi-btn pi-btn-primary" id="scrSaveBtn" onclick="CofpForms.saveScreening()">Save Screening</button></div>',
        '</div></div>',

        // Report cards are not filled in the app — they are produced elsewhere
        // (Teaching Strategies) and uploaded. A small modal keeps that consistent
        // with the other columns rather than a bare file dialog.
        '<div class="pi-overlay" id="rcOverlay"><div class="pi-modal">',
        '<div class="pi-modal-header"><h3 id="rcModalTitle">Report Card</h3>',
        '<button class="pi-close" onclick="CofpForms.closeReportUpload()" aria-label="Close">&times;</button></div>',
        '<div class="pi-modal-body">',
        '<div class="pi-section"><h4>Child</h4><div class="pi-value" id="rcChildName"></div></div>',
        '<div class="pi-section"><h4 id="rcWhich">Report Card</h4>',
        '<div class="doc-note">Upload the child\u2019s report card (PDF or a clear photo). It is filed in the child\u2019s folder and marks this column complete.</div>',
        '<div class="cls-upload-row"><input type="file" id="rcFile" accept=".pdf,.jpg,.jpeg,.png">',
        '<button type="button" class="pi-btn pi-btn-primary" id="rcBtn" onclick="CofpForms.uploadReportCard()">Upload report card</button>',
        '<span id="rcStatus" class="cls-upload-status"></span></div></div>',
        '</div>',
        '<div class="pi-modal-footer">',
        '<button class="pi-btn pi-btn-secondary" onclick="CofpForms.closeReportUpload()">Close</button></div>',
        '</div></div>',

        '<div id="printAllContainer"></div>'
    ].join('');

    var MODAL_CSS = [
        '.pi-overlay { display:none;position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:1000;align-items:center;justify-content:center; }',
        '.pi-overlay.open { display:flex; }',
        /* max-height stays 90vh so the modal never touches the browser edges, but the
           permission slip (the most vertically dense of these forms — a consent
           paragraph plus two full signature pads) is the reason .pi-modal-body and
           .pi-section padding below were tightened: on a typical laptop screen
           (~800px tall) it now fits without the inner scroll it needed before. */
        '.pi-modal { background:white;border-radius:12px;width:95%;max-width:800px;max-height:90vh;overflow-y:auto;box-shadow:0 8px 40px rgba(0,0,0,0.3); }',
        '.pi-modal-header { display:flex;align-items:center;justify-content:space-between;padding:12px 24px;border-bottom:1px solid #e5e7eb;position:sticky;top:0;background:white;z-index:2;border-radius:12px 12px 0 0; }',
        '.pi-modal-header h3 { margin:0;font-size:1.1rem;font-weight:700;color:#1e3a8a; }',
        '.pi-modal-header .pi-close { background:none;border:none;font-size:1.5rem;cursor:pointer;color:#6b7280;padding:4px 8px;border-radius:4px; }',
        '.pi-modal-header .pi-close:hover { background:#f3f4f6;color:#111; }',
        '.pi-modal-body { padding:16px 26px; }',
        /* Each section is a faintly separated block so the ~100-field form reads as a
           sequence of distinct cards rather than one undifferentiated wall of inputs.
           The permission slip / screening modals use the same class and look fine with
           this lighter treatment too. */
        '.pi-section { margin:0 0 18px;padding:0 0 16px;border-bottom:1px solid #f1f5f9; }',
        '.pi-section:last-child { border-bottom:none;margin-bottom:0;padding-bottom:0; }',
        '.pi-section h4 { font-size:0.74rem;font-weight:800;text-transform:uppercase;letter-spacing:0.07em;color:#1e3a8a;margin:0 0 12px 0;padding-bottom:7px;border-bottom:2px solid #eef2f7;display:flex;align-items:center;gap:8px; }',
        '.pi-grid { display:grid;grid-template-columns:1fr 1fr;gap:11px 18px;align-items:start; }',
        '.pi-grid.three { grid-template-columns:1fr 1fr 1fr; }',
        '.pi-field { display:flex;flex-direction:column;gap:5px; }',
        '.pi-field label { font-size:0.72rem;font-weight:600;color:#475569;line-height:1.35; }',
        '.pi-field .pi-value { font-size:0.85rem;font-weight:600;color:#0f172a;padding:7px 11px;background:#f8fafc;border:1px solid #eef2f7;border-radius:7px;min-height:26px;display:flex;align-items:center; }',
        /* Explicit background AND text colour on every control. The modal is a white
           form, but it is injected into pages with different themes (the dark staff
           portal among them). Without an explicit colour the text inherits the host
           page's — light text on this white modal, which rendered the score-status
           dropdowns unreadable (white-on-white) on My Page. Pin both so the modal
           reads the same everywhere. */
        '.pi-field textarea, .pi-field input[type=text], .pi-field input[type=date], .pi-field input[type=number] { font-size:0.85rem;padding:8px 11px;border:1px solid #d1d5db;border-radius:8px;font-family:inherit;resize:vertical;background:#fff;color:#111;transition:border-color .12s, box-shadow .12s; }',
        '.pi-field textarea { min-height:54px;line-height:1.45; }',
        '.pi-field textarea:focus, .pi-field input:focus { outline:none;border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,0.12); }',
        '.pi-field select { font-size:0.85rem;padding:8px 11px;border:1px solid #d1d5db;border-radius:8px;font-family:inherit;background:#fff;color:#111;transition:border-color .12s, box-shadow .12s; }',
        '.pi-field select:focus { outline:none;border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,0.12); }',
        '.pi-field select option { color:#111;background:#fff; }',
        /* The consent statement sits in its own soft panel so it reads as the formal
           declaration it is, with comfortable padding rather than hugging the edge. */
        '.pi-consent { background:#f8fafc;border:1px solid #eef2f7;border-radius:10px;'
            + 'padding:14px 20px;line-height:2.2; }',
        /* Inline fill-in-the-blank inputs that flow WITHIN the sentence. Underlined
           blanks that widen to fit their content (esp. two teacher names). */
        '.pi-inline { display:inline-block;width:170px;max-width:100%;font-size:0.9rem;font-family:inherit;color:#111;'
            + 'text-align:center;border:none;border-bottom:1.5px solid #9ca3af;background:transparent;'
            + 'padding:1px 6px;margin:0 3px;vertical-align:baseline; }',
        '.pi-inline::placeholder { color:#c4c9d2;font-style:normal; }',
        '.pi-inline:focus { outline:none;border-bottom-color:#2563eb;background:#eff6ff; }',
        '.pi-inline:hover { border-bottom-color:#2563eb; }',
        /* Teacher blank is widest — it can hold two full names. */
        '.pi-inline-italic { font-style:italic;width:250px; }',
        '.pi-inline-sm { width:100px; }',
        '.pi-full { grid-column:1/-1; }',
        '.pi-modal-footer { padding:12px 24px;border-top:1px solid #e5e7eb;display:flex;gap:10px;justify-content:flex-end;position:sticky;bottom:0;background:white;border-radius:0 0 12px 12px; }',
        '.pi-btn { padding:8px 18px;border-radius:6px;font-size:0.82rem;font-weight:600;cursor:pointer;border:1px solid transparent;transition:all 0.15s; }',
        '.pi-btn-primary { background:#2563eb;color:white; }',
        '.pi-btn-primary:hover { background:#1d4ed8; }',
        '.pi-btn-secondary { background:white;color:#374151;border-color:#d1d5db; }',
        '.pi-btn-secondary:hover { background:#f9fafb; }',
        '.pi-btn:disabled { opacity:0.5;cursor:not-allowed; }',
        '.pi-saved-badge { display:inline-flex;align-items:center;gap:4px;font-size:0.72rem;color:#059669;font-weight:600; }',
        '.pi-flags { display:flex;flex-wrap:wrap;gap:6px;padding:4px 0; }',
        '.pi-flag { padding:3px 9px;border-radius:12px;background:#fef2f2;color:#b91c1c;font-size:0.7rem;font-weight:700;white-space:nowrap; }',
        '.doc-note { font-size:0.72rem;color:#6b7280;margin:-4px 0 10px 0;line-height:1.5; }',
        /* The parent-questionnaire section when it is REQUIRED (PI beginning screening):
           a bright amber callout box so a teacher cannot miss that an upload is needed
           before the screening is complete. Only applied when scr-quest-required is set. */
        '#scrQuestSection.scr-quest-required { background:#f3effc;border:2px solid #7c5fd3;border-radius:10px;padding:14px 16px;margin-bottom:16px;box-shadow:0 1px 3px rgba(75,46,131,0.18); }',
        '#scrQuestSection.scr-quest-required h4 { color:#4b2e83;border-bottom-color:#d9cff2; }',
        '#scrQuestSection.scr-quest-required h4::before { content:"\\26A0 ";font-size:0.95rem; }',
        '#scrQuestSection.scr-quest-required .doc-note { color:#4b2e83;font-weight:600; }',
        /* Weighted eligibility criteria table — grouped sections with subtotals and
           highlighted qualifying rows. Shipped here so the modal is styled on any page
           that injects the shared modals (isbe.html defines its own inline copy). */
        '.doc-criteria { width:100%;border-collapse:collapse;font-size:0.76rem;margin-top:4px; }',
        '.doc-criteria thead th { text-align:left;font-size:0.62rem;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#64748b;padding:6px 8px;border-bottom:2px solid #e5e7eb;background:#f8fafc; }',
        '.doc-criteria td { padding:5px 8px;border-bottom:1px solid #f3f4f6;vertical-align:middle; }',
        '.doc-criteria tbody tr:hover { background:#f8fafc; }',
        '.doc-criteria select { font-size:0.76rem;padding:4px 6px;border:1px solid #d1d5db;border-radius:5px;font-family:inherit;background:white;width:100%; }',
        '.doc-criteria-picc { font-size:0.66rem;font-weight:700;color:#1d4ed8;white-space:nowrap; }',
        '.doc-criteria-pts { text-align:right;font-variant-numeric:tabular-nums;font-weight:600;white-space:nowrap; }',
        '.doc-criteria tfoot td { border-top:2px solid #2563eb;border-bottom:none;font-weight:700;font-size:0.8rem;color:#1d4ed8;padding-top:8px; }',
        '.doc-criteria th:nth-child(4), .doc-criteria td:nth-child(4) { width:90px; }',
        '.doc-crit-grouphdr th { text-align:left;font-size:0.66rem;font-weight:800;letter-spacing:0.03em;color:#334155;background:#eef2f7;padding:6px 8px;border-top:1px solid #e5e7eb;border-bottom:1px solid #e5e7eb; }',
        '.doc-crit-grouphdr th.doc-criteria-pts { text-align:right;color:#166534; }',
        '.doc-criteria tr.applies { background:#f0fdf4; }',
        '.doc-criteria tr.applies:hover { background:#e7f9ec; }',
        '.doc-criteria tr.applies td:first-child { font-weight:700;color:#14532d; }',
        '.cls-upload-row { display:flex;align-items:center;gap:10px;flex-wrap:wrap; }',
        '.cls-upload-row input[type=file] { font-size:0.8rem; }',
        '.cls-upload-status { font-size:0.75rem;font-weight:600; }',
        /* ── Parent Interview schema-rendered controls ──────────────────────────
           Redesigned so multi-option questions read cleanly and NOTHING overflows
           the modal (the old minmax(220px) auto-fit packed too many narrow columns,
           wrapped each label one word per line, and clipped the last column off the
           right edge, forcing a horizontal scrollbar). Options are now selectable
           cards: a comfortable min track that collapses to a single column before it
           can overflow, the label flowing normally beside the control, and a clear
           selected state. Kept identical across isbe.html / child-files / parent.html,
           which all render the same PI_INTERVIEW_SCHEMA. */
        // Hard stop on horizontal overflow: no rendered control may exceed its column.
        '.pi-modal-body, .pi-section, .pi-grid, .pi-field { min-width:0; }',
        '.pi-field input, .pi-field textarea, .pi-field select { max-width:100%;box-sizing:border-box; }',
        // Option groups: auto-fill with a min() track so they wrap to fewer columns
        // (down to one) rather than ever running past the modal edge.
        '.pi-radio-row, .pi-check-grid { grid-column:1 / -1;display:grid;grid-template-columns:repeat(auto-fill, minmax(min(100%, 230px), 1fr));gap:8px;padding:2px 0 2px; }',
        // A short 2-3 option radio (Easy/Difficult, Yes/No/Unsure) packs to content.
        '.pi-radio-row.pi-short { display:flex;flex-wrap:wrap;gap:8px; }',
        '.pi-radio-row.pi-short .pi-opt { flex:0 1 auto;min-width:120px; }',
        // Each option is a card: bordered, padded, full-width click target, label
        // flowing normally (overflow-wrap only breaks a genuinely long word).
        '.pi-opt { display:flex;align-items:flex-start;gap:9px;min-width:0;font-size:0.82rem;color:#1f2937;cursor:pointer;'
            + 'line-height:1.35;overflow-wrap:anywhere;border:1px solid #e5e7eb;border-radius:9px;background:#fff;'
            + 'padding:9px 12px;transition:border-color .12s, background .12s, box-shadow .12s; }',
        '.pi-opt:hover { border-color:#bfd4fb;background:#f8faff; }',
        '.pi-opt input { flex:0 0 auto;margin:1px 0 0;width:16px;height:16px;accent-color:#2563eb;cursor:pointer; }',
        // Selected state — tinted card with a blue ring. :has() is supported on every
        // browser this app targets; the plain card is a graceful fallback otherwise.
        '.pi-opt:has(input:checked) { border-color:#2563eb;background:#eff4ff;box-shadow:inset 0 0 0 1px #2563eb;color:#1e3a8a;font-weight:600; }',
        // Yes/No stays a compact inline pair of the same cards.
        '.pi-yesno { display:flex;gap:8px;flex-wrap:wrap; }',
        '.pi-yesno .pi-opt { flex:0 1 auto;min-width:92px;justify-content:flex-start; }',
        // Repeat tables read as real tables: a tinted header strip, roomy inputs, and a
        // horizontal scroll contained to the table (never the whole modal).
        '.pi-repeat { grid-column:1 / -1;overflow-x:auto;border:1px solid #eef2f7;border-radius:10px;padding:4px; }',
        '.pi-repeat table { width:100%;border-collapse:separate;border-spacing:0;font-size:0.8rem;min-width:360px; }',
        '.pi-repeat th { text-align:left;font-size:0.64rem;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:0.05em;padding:6px 8px 7px;background:#f8fafc;border-bottom:1px solid #eef2f7; }',
        '.pi-repeat th:first-child { border-top-left-radius:7px; }',
        '.pi-repeat th:last-child { border-top-right-radius:7px; }',
        '.pi-repeat td { padding:4px 6px;vertical-align:middle; }',
        '.pi-repeat td input { width:100%;box-sizing:border-box;font-size:0.8rem;padding:7px 9px;border:1px solid #d1d5db;border-radius:7px;font-family:inherit; }',
        '.pi-repeat td input:focus { outline:none;border-color:#2563eb;box-shadow:0 0 0 2px rgba(37,99,235,0.1); }',
        '.pi-repeat .pi-rowdel { background:none;border:none;color:#b91c1c;cursor:pointer;font-size:1.05rem;padding:0 6px;line-height:1;border-radius:5px; }',
        '.pi-repeat .pi-rowdel:hover { background:#fef2f2; }',
        '.pi-repeat-add { margin:8px 2px 2px;font-size:0.76rem;font-weight:600;color:#2563eb;background:#f5f8ff;border:1px dashed #93c5fd;border-radius:8px;padding:7px 14px;cursor:pointer;transition:background .12s; }',
        '.pi-repeat-add:hover { background:#e9f1ff; }',
        // Prefill tint: a soft highlight + a left accent so "this came from the record"
        // reads at a glance, applied to the whole field (works for option groups too).
        '.pi-prefilled input, .pi-prefilled textarea, .pi-prefilled select { background:#f0f7ff;border-color:#bfd4fb; }',
        '.pi-prefilled > label { color:#1d4ed8; }',
        '.pi-prefilled > label::after { content:" \\00b7 from record";font-weight:600;font-size:0.66rem;color:#60a5fa;letter-spacing:0.02em; }',
        // Section header with an inline N/A toggle (Parent/Guardian 2): the title and the
        // toggle sit on one row, the toggle right-aligned and in normal case.
        '.pi-section h4.pi-section-head { justify-content:space-between; }',
        '.pi-section-na, .pi-sameaddr { display:inline-flex;align-items:center;gap:7px;cursor:pointer;'
            + 'font-weight:600;letter-spacing:0;text-transform:none; }',
        '.pi-section-na { font-size:0.72rem;color:#475569;background:#f8fafc;border:1px solid #e5e7eb;border-radius:999px;padding:5px 12px; }',
        '.pi-section-na:hover { border-color:#bfd4fb;background:#f8faff; }',
        '.pi-section-na input, .pi-sameaddr input { width:15px;height:15px;accent-color:#2563eb;cursor:pointer;margin:0; }',
        // "Same address as Parent/Guardian 1" sits just above the Address field.
        '.pi-sameaddr { font-size:0.72rem;color:#1d4ed8;margin-bottom:2px; }',
        // A mirrored (locked) address field reads as filled-from-elsewhere, not editable.
        '.pi-field input.pi-mirrored { background:#f1f5f9;color:#475569;cursor:not-allowed; }',
        '@media print { .cls-upload-row { display:none !important; } }',
        /* Parent Interview printed as a fillable PAPER form: prefilled values print as
           text on a line, everything else as a blank writing line. Mirrors isbe.html. */
        '@media print {',
        '  #piOverlay[data-printing] .pi-modal, #piOverlay[data-printing] .pi-modal * { -webkit-print-color-adjust:exact;print-color-adjust:exact; }',
        '  #piOverlay[data-printing] #piScanSection, #piOverlay[data-printing] #piPrefillNote, #piOverlay[data-printing] .doc-note, #piOverlay[data-printing] .pi-repeat-add, #piOverlay[data-printing] .pi-rowdel { display:none !important; }',
        '  #piOverlay[data-printing] .pi-section { margin-bottom:14px;break-inside:avoid; }',
        '  #piOverlay[data-printing] .pi-section h4 { color:#000;font-size:0.78rem; }',
        '  #piOverlay[data-printing] .pi-field label { color:#000;font-size:0.72rem; }',
        '  #piOverlay[data-printing] .pi-value { background:none;padding:2px 0;min-height:0;font-weight:600; }',
        '  #piOverlay[data-printing] .pi-field input[type=text], #piOverlay[data-printing] .pi-field input[type=date], #piOverlay[data-printing] .pi-field select, #piOverlay[data-printing] .pi-repeat td input { border:none;border-bottom:1px solid #6b7280;border-radius:0;background:none;padding:2px 2px;min-height:20px;-webkit-appearance:none;appearance:none;color:#000;font-weight:600; }',
        '  #piOverlay[data-printing] .pi-field textarea { border:none;border-radius:0;background:none;padding:0;resize:none;color:#000;font-weight:600;min-height:0;height:3.9em;overflow:hidden;background-image:repeating-linear-gradient(to bottom, transparent 0, transparent calc(1.3em - 1px), #9ca3af calc(1.3em - 1px), #9ca3af 1.3em);line-height:1.3em; }',
        '  #piOverlay[data-printing] .pi-full textarea { height:5.2em; }',
        '  #piOverlay[data-printing] .pi-prefilled input, #piOverlay[data-printing] .pi-prefilled textarea, #piOverlay[data-printing] .pi-prefilled select { background-image:none;background:none; }',
        '  #piOverlay[data-printing] .pi-field select { color:transparent; }',
        '  #piOverlay[data-printing] .pi-prefilled select { color:#000; }',
        '  #piOverlay[data-printing] .pi-opt { color:#000;font-size:0.8rem;border:none;background:none;box-shadow:none;padding:2px 0;font-weight:400; }',
        '  #piOverlay[data-printing] .pi-opt input { -webkit-appearance:auto;appearance:auto; }',
        '  #piOverlay[data-printing] .pi-repeat th { color:#000; }',
        '  #piOverlay[data-printing] .pi-repeat td { border-bottom:1px solid #e5e7eb; }',
        '  #piOverlay[data-printing] #piParentSigPad, #piOverlay[data-printing] #piStaffSigPad { border:none;border-bottom:1px solid #000;height:2.2em;background:none; }',
        '  #piOverlay[data-printing] #piParentSigPad *, #piOverlay[data-printing] #piStaffSigPad * { display:none !important; }',
        '}',
        '#printAllContainer { display:none; }',
        '.print-value { display:inline-block;min-height:1em; }',
        '@media print {',
        '  .pi-overlay:not([data-printing]) { display:none !important; }',
        '  .pi-overlay[data-printing] .pi-modal, .pi-overlay[data-printing] .pi-modal * { visibility:visible; }',
        '  .pi-overlay[data-printing] { display:block !important;position:static;background:none; }',
        '  .pi-overlay[data-printing] .pi-modal { position:static;width:100%;max-width:100%;max-height:none;overflow:visible;box-shadow:none;border-radius:0;margin:0; }',
        '  .pi-overlay[data-printing] .pi-modal-footer { display:none; }',
        '  .pi-overlay[data-printing] .pi-modal-header .pi-close { display:none; }',
        '  .pi-overlay[data-printing] input::placeholder, .pi-overlay[data-printing] textarea::placeholder { color:transparent !important;opacity:0 !important; }',
        '  #printAllContainer[data-printing] { display:block !important;position:static;visibility:visible; }',
        '  #printAllContainer[data-printing] * { visibility:visible; }',
        '  #printAllContainer[data-printing] .print-page { page-break-after:always;break-after:page; }',
        '  #printAllContainer[data-printing] .print-page:last-child { page-break-after:auto;break-after:auto; }',
        '  #printAllContainer[data-printing] .pi-modal { position:static;width:100%;max-width:100%;box-shadow:none;border-radius:0;margin:0; }',
        '  #printAllContainer[data-printing] .print-value { border-bottom:1px solid #9ca3af;min-width:120px;padding:2px 4px;font-weight:600; }',
        '}'
    ].join('\n');

    function injectAssets() {
        // If the page already has the modals (isbe.html ships them inline), don't
        // add a second set — the ids must stay unique.
        if (!document.getElementById('piOverlay')) {
            var wrap = document.createElement('div');
            wrap.innerHTML = MODAL_HTML;
            while (wrap.firstChild) document.body.appendChild(wrap.firstChild);
        }
        if (!document.getElementById('cofp-forms-css')) {
            var style = document.createElement('style');
            style.id = 'cofp-forms-css';
            style.textContent = MODAL_CSS;
            document.head.appendChild(style);
        }
    }

    // ── Public API ─────────────────────────────────────────────────────────────
    var api = {
        init: function (context) {
            ctx = context;
            // A page that already has the markup (isbe.html) can pass
            // injectAssets:false to keep using its own inline modals/CSS.
            if (context.injectAssets !== false) injectAssets();
            return api;
        },
        // form entry points
        openInterview: openInterview,
        saveInterview: saveInterview,
        closeInterview: closeInterview,
        printInterview: printInterview,
        uploadInterviewScan: uploadInterviewScan,
        openPermissionSlip: openPermissionSlip,
        savePermissionSlip: savePermissionSlip,
        closePermissionSlip: closePermissionSlip,
        openExitInterview: openExitInterview,
        saveExitInterview: saveExitInterview,
        closeExitInterview: closeExitInterview,
        printExitInterview: printExitInterview,
        openResultsShared: openResultsShared,
        saveResultsShared: saveResultsShared,
        closeResultsShared: closeResultsShared,
        printResultsShared: printResultsShared,
        openScreening: openScreening,
        saveScreening: saveScreening,
        closeScreening: closeScreening,
        printScreening: printScreening,
        uploadScreeningQuestionnaire: uploadScreeningQuestionnaire,
        refreshScreeningAge: refreshScreeningAge,
        openReportUpload: openReportUpload,
        closeReportUpload: closeReportUpload,
        uploadReportCard: uploadReportCard,
        printAllForColumn: printAllForColumn,
        loadSignatures: loadSignatures,
        // shared helpers the classroom view needs
        COLUMNS: COLUMNS,
        columnHasForm: columnHasForm,
        isLateEnrollee: isLateEnrollee,
        screeningDeadline: screeningDeadline,
        sortByName: sortByName,
        getRoom: getRoom,
        getTeacher: getTeacher
    };

    global.CofpForms = api;
})(window);
