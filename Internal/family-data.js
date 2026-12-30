/* Families: the parents/guardians and the family's own risk answers, held once and reused.

   WHY THIS EXISTS
   The family's details used to live only on the pre-enrollment application
   (PreEnrollment). An enrolled child (rptMasterEnrollment) reached them through one link
   column, PreEnrollmentId, or by guessing a match on name and birth date. A child entered
   by hand, or a typo in either record, lost the parent's name, phone, email and every risk
   answer. The PI enrollment spreadsheet found a parent for 2 of 17 children for that reason.

   THE MODEL (phase 1 of the enrollment redesign; see the design note in the session)
     Households        one per family; the address. Siblings share one.
     Guardians         Parent/Guardian 1, 2 ... of a household, in the same terms the
                       Parent Interview uses (name, relationship, phone, email, employer...).
     ChildRiskFactors  one row per child: the weighted-eligibility questions the family
                       answers on the application. Column names are the APPLICATION'S own
                       (Homeless, FosterAdopted, ...), on purpose: the weighted score and the
                       Parent Interview crosswalk (PI_INTERVIEW_PREFILL) already speak those
                       names, so a value here drops straight into both with no second mapping.
     rptMasterEnrollment.HouseholdId  the child's family.

   WHO FILLS IT
     - Enrolling a child from the waiting list copies the application in (adoptApplication).
     - A one-time backfill builds it for children already enrolled (plan / applyPlan), with
       uncertain matches held back for a person to confirm.
     - Staff maintain it on the Enrolled Students form (save, link).
   WHO READS IT (family record first, the old sources as fallback)
     the Parent Interview prefill, the parent portal, the permission-slip name, the weighted
     eligibility score and the PI enrollment spreadsheet.

   Every read here goes through runSQLRows with derived tables (no CTEs: see sql-reads.md),
   and a failed read is an error, never an empty family. */
'use strict';

/* The risk questions, in the order the application asks them. [column, label, options].
   options: the allowed answers (default Yes / No). The label is the application's question,
   shortened, so staff confirming an answer read what the family was asked. */
const RISK_FIELDS = [
    ['FosterAdopted', 'Child is a foster child or adopted'],
    ['ActiveMilitary', 'A parent is an active military service member'],
    ['LivingSituation', 'Child lives with', ['Both Parents', 'Single Parent']],
    ['Homeless', 'Family is experiencing homelessness'],
    ['NoHSDiploma', 'Primary caregiver has not finished high school or a GED'],
    ['TeenParent', 'Parent was a teen at the birth, or is under 21 now'],
    ['BornOutsideUS', 'Child, or a parent/caregiver, was born outside the US'],
    ['NonEnglishHome', 'Parent/caregiver mainly speaks a language other than English at home'],
    ['ParentEll', 'Parent/caregiver is still learning English'],
    ['PriorEarlyLearning', 'Child was in a formal early learning program before'],
    ['BrightpointSubsidy', 'Family receives Brightpoint childcare subsidies'],
    ['IEP', 'Child has an IEP, or was referred for a special-education evaluation'],
    ['EarlyIntervention', 'Child (or a sibling) is in early intervention or special education'],
    ['ScreeningDelayNoEi', 'A screening suggested a delay, with no Early Intervention referral'],
    ['AbuseHistory', 'Child has a history of abuse, neglect or domestic violence'],
    ['MentalIllness', 'Someone in the household has a mental, chronic or terminal illness'],
    ['DcfsInvolvement', 'DCFS has been involved with the family'],
    ['SubstanceAbuse', 'History of alcohol or drug abuse in the household'],
    ['CaregiverOther', 'Child is raised by a caregiver other than a parent'],
    ['FamilyDeath', 'Recent death of a parent, sibling or child in the immediate family'],
    ['LowBirthWeight', 'Child was low birth weight or diagnosed with failure to thrive'],
    ['ParentIncarcerated', 'A parent or primary caregiver is incarcerated'],
    ['IncomeBelow50Fpl', 'Household income is below half the federal poverty level'],
];
const RISK_COLS = RISK_FIELDS.map(f => f[0]);
const RISK_OPTIONS = {};
RISK_FIELDS.forEach(f => { RISK_OPTIONS[f[0]] = f[2] || ['Yes', 'No']; });

// [column, max length]. The Parent Interview's Parent/Guardian block, minus what is the
// interview's alone (date of birth, marital status, highest grade).
const GUARDIAN_COLS = [
    ['FirstName', 100], ['LastName', 100], ['Relationship', 60], ['Phone', 40], ['Email', 200],
    ['Employer', 200], ['WorkPhone', 40], ['Language', 60], ['TranslatorNeeded', 10],
];
const HOUSEHOLD_COLS = [['Address', 300], ['City', 100], ['State', 40], ['Zip', 20]];
const MAX_GUARDIANS = 4;

const ENSURE_SQL = `IF OBJECT_ID(N'dbo.Households', N'U') IS NULL
    CREATE TABLE dbo.Households (
        Id        INT IDENTITY(1,1) PRIMARY KEY,
        Address   NVARCHAR(300) NULL,
        City      NVARCHAR(100) NULL,
        State     NVARCHAR(40)  NULL,
        Zip       NVARCHAR(20)  NULL,
        Notes     NVARCHAR(1000) NULL,
        CreatedAt DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
        UpdatedAt DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
        UpdatedBy NVARCHAR(100) NULL
    );
GO
IF OBJECT_ID(N'dbo.Guardians', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Guardians (
        Id               INT IDENTITY(1,1) PRIMARY KEY,
        HouseholdId      INT NOT NULL CONSTRAINT FK_Guardians_Households REFERENCES dbo.Households(Id) ON DELETE CASCADE,
        SortOrder        INT NOT NULL DEFAULT 1,
${GUARDIAN_COLS.map(([c, n]) => `        ${c} NVARCHAR(${n}) NULL,`).join('\n')}
        Source           NVARCHAR(40)  NULL,
        CreatedAt        DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
        UpdatedAt        DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
        UpdatedBy        NVARCHAR(100) NULL
    );
    CREATE INDEX IX_Guardians_Household ON dbo.Guardians (HouseholdId, SortOrder);
END
GO
IF OBJECT_ID(N'dbo.ChildRiskFactors', N'U') IS NULL
    CREATE TABLE dbo.ChildRiskFactors (
        StudentId           INT NOT NULL PRIMARY KEY,
${RISK_COLS.map(c => `        ${c} NVARCHAR(50) NULL,`).join('\n')}
        SourceApplicationId INT NULL,
        AppliedAt           NVARCHAR(10) NULL,
        Source              NVARCHAR(40) NULL,
        UpdatedAt           DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
        UpdatedBy           NVARCHAR(100) NULL
    );
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='HouseholdId')
    ALTER TABLE rptMasterEnrollment ADD HouseholdId INT NULL;
GO
SELECT 'FAMILY_READY=1';
`;

/* ── Pure helpers (exported for tests) ─────────────────────────────────────────── */
const clean = v => String(v == null ? '' : v).replace(/[\u0000-\u001F]/g, ' ').trim();
const normName = s => clean(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const digits = s => clean(s).replace(/\D/g, '');
// Yes / No in one spelling; anything else kept as typed so nothing is lost.
function normAnswer(col, v) {
    const t = clean(v);
    if (!t) return '';
    if (col === 'LivingSituation') {
        if (/^both/i.test(t)) return 'Both Parents';
        if (/^single/i.test(t)) return 'Single Parent';
        return t.slice(0, 50);
    }
    if (/^(y|yes|true|1)$/i.test(t)) return 'Yes';
    if (/^(n|no|false|0)$/i.test(t)) return 'No';
    return t.slice(0, 50);
}
// "Lexi Gunter" -> { FirstName: 'Lexi', LastName: 'Gunter' }; one word is a first name.
function splitName(full) {
    const parts = clean(full).split(/\s+/).filter(Boolean);
    if (!parts.length) return { FirstName: '', LastName: '' };
    if (parts.length === 1) return { FirstName: parts[0], LastName: '' };
    return { FirstName: parts.slice(0, -1).join(' '), LastName: parts[parts.length - 1] };
}
const fullName = g => (clean(g.FirstName) + ' ' + clean(g.LastName)).trim();
// What makes two guardian records the same family: an email, else the last 10 phone digits.
function contactKey(g) {
    const e = clean(g && g.Email).toLowerCase();
    if (/@/.test(e)) return 'e:' + e;
    const p = digits(g && g.Phone);
    if (p.length >= 7) return 'p:' + p.slice(-10);
    return '';
}

/* The best application for a child, from a light list of applications. Tiers, best first:
     1 the stored link           2 child name + birth date   (both certain)
     3 child name only           4 birth date + first name
     5 both names inside the application's child name        (3-5 need a person to confirm)
   The newest application wins within a tier. Returns { app, tier } or null. */
const TIER_LABEL = { 1: 'linked to the application', 2: 'name and birth date match',
    3: 'name matches, birth date does not', 4: 'birth date and first name match', 5: 'both names appear in the application' };
function matchApplication(child, apps, parseDate) {
    const first = normName(child.First_Name), last = normName(child.Last_Name);
    const full = (first + ' ' + last).trim();
    const dob = parseDate(child.Birth_date);
    const linked = parseInt(child.PreEnrollmentId, 10) || 0;
    const newestFirst = apps.slice().sort((a, b) => (parseInt(b.Id, 10) || 0) - (parseInt(a.Id, 10) || 0));
    const tests = [
        a => linked && (parseInt(a.Id, 10) || 0) === linked,
        a => full && normName(a.ChildName) === full && dob && parseDate(a.ChildBirthDate) === dob,
        a => full && normName(a.ChildName) === full,
        a => first && dob && parseDate(a.ChildBirthDate) === dob && (normName(a.ChildName) + ' ').indexOf(first + ' ') === 0,
        a => first && last && (' ' + normName(a.ChildName) + ' ').indexOf(' ' + first + ' ') !== -1
                            && (' ' + normName(a.ChildName) + ' ').indexOf(' ' + last + ' ') !== -1,
    ];
    for (let t = 0; t < tests.length; t++) {
        const hit = newestFirst.find(tests[t]);
        if (hit) return { app: hit, tier: t + 1 };
    }
    return null;
}

module.exports = function makeFamilyData({ runSQL, runSQLRows, esc, parseLooseDate, PI_INTERVIEW_ORDER, suggestRiskAnswers }) {
    const parseDate = s => parseLooseDate(s) || '';
    const txt = v => { const t = clean(v); return t ? esc(t) : 'NULL'; };
    let ensured = false;

    function ensure() {
        if (ensured) return { ok: true };
        const r = runSQL(ENSURE_SQL);
        if (!r.ok) return { ok: false, error: r.error };
        if (r.sqlError) return { ok: false, error: r.sqlError };
        if (!/FAMILY_READY=1/.test(r.data || '')) return { ok: false, error: 'The family tables could not be checked.' };
        ensured = true;
        return { ok: true };
    }
    const rows = (sql, what) => {
        const r = runSQLRows(sql);
        if (!r.ok) throw new Error('Could not read ' + what + ': ' + r.error);
        return r.rows;
    };
    const idList = ids => {
        const list = Array.from(new Set((ids || []).map(n => parseInt(n, 10)).filter(n => n > 0)));
        return list.length ? list.join(',') : '0';
    };

    /* ── Reading ───────────────────────────────────────────────────────────────── */
    function guardianRows(householdIds) {
        return rows(`SELECT Id, HouseholdId, SortOrder, ${GUARDIAN_COLS.map(([c]) => `ISNULL(${c},'') AS ${c}`).join(', ')},
                            ISNULL(Source,'') AS Source
                     FROM dbo.Guardians WHERE HouseholdId IN (${idList(householdIds)})
                     ORDER BY HouseholdId, SortOrder, Id`, 'the parents/guardians');
    }
    function riskRows(studentIds) {
        return rows(`SELECT StudentId, ${RISK_COLS.map(c => `ISNULL(${c},'') AS ${c}`).join(', ')},
                            ISNULL(SourceApplicationId,0) AS SourceApplicationId, ISNULL(AppliedAt,'') AS AppliedAt,
                            ISNULL(Source,'') AS Source, CONVERT(NVARCHAR(16), UpdatedAt, 120) AS UpdatedAt,
                            ISNULL(UpdatedBy,'') AS UpdatedBy
                     FROM dbo.ChildRiskFactors WHERE StudentId IN (${idList(studentIds)})`, 'the risk answers');
    }

    /* Everything the Enrolled Students form shows for one child. */
    function read(studentId) {
        const e = ensure();
        if (!e.ok) return { status: 500, error: 'The family tables are not available: ' + e.error };
        const id = parseInt(studentId, 10);
        if (!(id > 0)) return { status: 400, error: 'Which child?' };
        try {
            const kid = rows(`SELECT Id, ISNULL(First_Name,'') AS First_Name, ISNULL(Last_Name,'') AS Last_Name,
                                     ISNULL(Birth_date,'') AS Birth_date,
                                     ISNULL(HouseholdId,0) AS HouseholdId, ISNULL(PreEnrollmentId,0) AS PreEnrollmentId
                              FROM rptMasterEnrollment WHERE Id=${id}`, 'the child')[0];
            if (!kid) return { status: 404, error: 'No child with that id.' };
            const hid = parseInt(kid.HouseholdId, 10) || 0;
            let household = null, guardians = [], siblings = [];
            if (hid) {
                const h = rows(`SELECT Id, ${HOUSEHOLD_COLS.map(([c]) => `ISNULL(${c},'') AS ${c}`).join(', ')}
                                FROM dbo.Households WHERE Id=${hid}`, 'the household')[0];
                if (h) {
                    household = h;
                    guardians = guardianRows([hid]);
                    siblings = rows(`SELECT Id, ISNULL(First_Name,'') AS First_Name, ISNULL(Last_Name,'') AS Last_Name,
                                            ISNULL(CAST(Active AS NVARCHAR(10)),'') AS Active
                                     FROM rptMasterEnrollment WHERE HouseholdId=${hid} AND Id<>${id}
                                     ORDER BY Last_Name, First_Name`, 'the siblings');
                }
            }
            const risk = riskRows([id])[0] || null;
            /* Nothing saved yet: offer what our records already say, so the form opens filled
               in rather than blank. Shown as unsaved; Update Student keeps it. A failure
               here is reported beside the form, never as an empty family. */
            let suggested = null, suggestError = '';
            if (!household || !guardians.length || !risk) {
                try { suggested = suggestFor(kid, { wantFamily: !household || !guardians.length, wantRisk: !risk }); }
                catch (err) { suggestError = err.message; }
            }
            return {
                ok: true, studentId: id, household, guardians, suggested, suggestError,
                siblings: siblings.map(s => ({ id: s.Id, name: (clean(s.First_Name) + ' ' + clean(s.Last_Name)).trim(), active: /^yes$/i.test(clean(s.Active)) })),
                risk: risk ? pick(risk, RISK_COLS) : null,
                riskMeta: risk ? { source: risk.Source, appliedAt: risk.AppliedAt, applicationId: parseInt(risk.SourceApplicationId, 10) || 0,
                                   updatedAt: risk.UpdatedAt, updatedBy: risk.UpdatedBy } : null,
                questions: RISK_FIELDS.map(([col, label]) => ({ col, label, options: RISK_OPTIONS[col] }))
            };
        } catch (err) { return { status: 500, error: err.message }; }
    }
    const pick = (o, keys) => { const out = {}; keys.forEach(k => { out[k] = clean(o[k]); }); return out; };

    /* What our records say about one child's family, for a form that has nothing saved:
         guardians + address  from the Parent Interview (staff-confirmed), else the matched
                              application (with how it matched, so a loose match can be checked)
         joinHouseholdId      a family already here with the same parent email/phone (a sibling)
         risk                 the answers the Weighted Eligibility form is built from
                              (application, enrollment row, Parent Interview) */
    function suggestFor(kid, want) {
        const id = parseInt(kid.Id, 10);
        const out = {};
        if (want.wantFamily) {
            const iv = interviewGuardians([id])[String(id)];
            let app = null, tier = 0;
            if (!iv) {
                const apps = rows(`SELECT Id, ISNULL(ChildName,'') AS ChildName, ISNULL(ChildBirthDate,'') AS ChildBirthDate FROM PreEnrollment`, 'the applications');
                const m = matchApplication(kid, apps, parseDate);
                if (m) { app = applicationsFull([m.app.Id])[0] || null; tier = m.tier; }
            }
            let g = iv ? iv.guardians : (app ? [guardianFromApp(app)].filter(x => x.FirstName || x.LastName) : []);
            let fromSlip = false;
            // Neither an interview nor an application names a parent: the permission slip may.
            if (!g.length) {
                const sl = slipGuardians([id])[String(id)];
                if (sl) { g = [sl]; fromSlip = true; }
            }
            if (g.length) {
                out.guardians = g.map(x => { const o = {}; GUARDIAN_COLS.forEach(([c]) => { o[c] = clean(x[c]); }); o.Source = x.Source; return o; });
                out.household = iv && (iv.household.Address || iv.household.City) ? iv.household : (app ? householdFromApp(app) : null);
                out.familySource = iv ? 'the Parent Interview' : (fromSlip ? 'the permission slip' : 'the pre-enrollment application');
                if (app && !fromSlip && tier >= 3) out.familyCheck = 'The application was matched to this child loosely (' + TIER_LABEL[tier]
                    + ': "' + clean(app.ChildName) + '"). Check it is this child\u2019s family before saving.';
                const key = contactKey(g[0]);
                const hid = key ? householdByContact(key) : 0;
                if (hid && hid !== (parseInt(kid.HouseholdId, 10) || 0)) out.joinHouseholdId = hid;
            }
        }
        if (want.wantRisk && typeof suggestRiskAnswers === 'function') {
            const s = suggestRiskAnswers([id])[String(id)];
            if (s && RISK_COLS.some(c => s.answers[c])) {
                out.risk = pick(s.answers, RISK_COLS);
                out.riskSources = s.sources;
                out.applicationId = s.applicationId || 0;
            }
        }
        return Object.keys(out).length ? out : null;
    }

    /* Households to offer when linking siblings: each with its first guardian and children. */
    function households() {
        const e = ensure();
        if (!e.ok) return { status: 500, error: 'The family tables are not available: ' + e.error };
        try {
            const list = rows(`SELECT h.Id,
                    ISNULL((SELECT TOP 1 LTRIM(RTRIM(ISNULL(g.FirstName,'') + N' ' + ISNULL(g.LastName,'')))
                            FROM dbo.Guardians g WHERE g.HouseholdId = h.Id ORDER BY g.SortOrder, g.Id), N'') AS Guardian,
                    ISNULL((SELECT STRING_AGG(LTRIM(RTRIM(ISNULL(e.First_Name,'') + N' ' + ISNULL(e.Last_Name,''))), N', ')
                            FROM rptMasterEnrollment e WHERE e.HouseholdId = h.Id), N'') AS Children
                FROM dbo.Households h
                WHERE EXISTS (SELECT 1 FROM rptMasterEnrollment e WHERE e.HouseholdId = h.Id)
                ORDER BY Guardian`, 'the households');
            return { ok: true, households: list.map(h => ({ id: h.Id, guardian: clean(h.Guardian), children: clean(h.Children) })) };
        } catch (err) { return { status: 500, error: err.message }; }
    }

    /* What the readers need, for many children at once:
         { [studentId]: { guardians:[...], household:{...}|null, risk:{...}|null } } */
    function forChildren(studentIds) {
        const e = ensure();
        if (!e.ok) throw new Error('The family tables are not available: ' + e.error);
        const kids = rows(`SELECT Id, ISNULL(HouseholdId,0) AS HouseholdId FROM rptMasterEnrollment WHERE Id IN (${idList(studentIds)})`, 'the children');
        const hids = kids.map(k => parseInt(k.HouseholdId, 10) || 0).filter(Boolean);
        const hh = hids.length ? rows(`SELECT Id, ${HOUSEHOLD_COLS.map(([c]) => `ISNULL(${c},'') AS ${c}`).join(', ')}
                                       FROM dbo.Households WHERE Id IN (${idList(hids)})`, 'the households') : [];
        const gs = hids.length ? guardianRows(hids) : [];
        const risks = riskRows(studentIds);
        const out = {};
        kids.forEach(k => {
            const hid = parseInt(k.HouseholdId, 10) || 0;
            out[String(k.Id)] = {
                household: hh.find(h => String(h.Id) === String(hid)) || null,
                guardians: gs.filter(g => String(g.HouseholdId) === String(hid)),
                risk: (() => { const r = risks.find(x => String(x.StudentId) === String(k.Id)); return r ? pick(r, RISK_COLS) : null; })()
            };
        });
        return out;
    }

    /* The family record in the SAME shape as /api/student-intake (ParentFirst, Phone,
       Homeless ...), so it can be laid over an application record and every existing
       reader keeps working. Only non-blank values are returned, so an overlay never
       replaces an answer with nothing. Extra keys (Relationship, Parent2Name ...) are read
       by the Parent Interview crosswalk. */
    function intakeShape(f) {
        const out = {};
        const put = (k, v) => { const t = clean(v); if (t) out[k] = t; };
        if (!f) return out;
        const [g1, g2] = f.guardians || [];
        if (g1) {
            put('ParentFirst', g1.FirstName); put('ParentLast', g1.LastName); put('Phone', g1.Phone); put('Email', g1.Email);
            put('ParentRelationship', g1.Relationship); put('ParentEmployer', g1.Employer); put('ParentWorkPhone', g1.WorkPhone);
            put('ParentLanguage', g1.Language); put('ParentTranslator', g1.TranslatorNeeded);
        }
        if (g2) {
            put('Parent2Name', fullName(g2)); put('Parent2Phone', g2.Phone); put('Parent2Email', g2.Email);
            put('Parent2Employer', g2.Employer); put('Parent2WorkPhone', g2.WorkPhone); put('Parent2Language', g2.Language);
        }
        if (f.household) { put('Address', f.household.Address); put('City', f.household.City); put('State', f.household.State); put('Zip', f.household.Zip); }
        /* The family's risk answers (ChildRiskFactors) are deliberately NOT laid over the
           application here (Dec 2026). The weighted eligibility form and score, and the
           Parent Interview prefill, take those answers from the pre-enrollment application
           (then the enrollment row, then the interview). The record is no longer edited
           anywhere in the app, so it must not be able to override the application. */
        return out;
    }
    function intakeFor(studentId) {
        const m = forChildren([studentId]);
        return intakeShape(m[String(parseInt(studentId, 10))]);
    }
    // Primary guardian's name per child ('' when none): the spreadsheet and the permission slip.
    function guardianNames(studentIds) {
        const m = forChildren(studentIds), out = {};
        Object.keys(m).forEach(id => { const g = (m[id].guardians || [])[0]; out[id] = g ? fullName(g) : ''; });
        return out;
    }

    /* ── Writing ──────────────────────────────────────────────────────────────────
       One child's family from the form. Guardians are the household's, so a change shows
       for every sibling. Ids sent for guardians must belong to this household; any of the
       household's guardians not sent are removed. Risk answers are validated against the
       allowed answers (or left as they were). Runs as one transaction. */
    function save(studentId, body, by) {
        const e = ensure();
        if (!e.ok) return { status: 500, error: 'The family tables are not available: ' + e.error };
        const id = parseInt(studentId, 10);
        if (!(id > 0)) return { status: 400, error: 'Which child?' };
        body = body || {};
        const who = esc(clean(by || 'unknown').slice(0, 100));

        const gIn = Array.isArray(body.guardians) ? body.guardians : [];
        if (gIn.length > MAX_GUARDIANS) return { status: 400, error: 'At most ' + MAX_GUARDIANS + ' parents/guardians.' };
        const guardians = [];
        for (const g of gIn) {
            const row = {};
            GUARDIAN_COLS.forEach(([c, n]) => { row[c] = clean(g && g[c]).slice(0, n); });
            const any = GUARDIAN_COLS.some(([c]) => row[c]);
            if (!any) continue;                                     // a blank row is simply dropped
            if (!row.FirstName && !row.LastName) return { status: 400, error: 'Each parent/guardian needs a name.' };
            if (row.Email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(row.Email)) return { status: 400, error: 'That email address does not look right: ' + row.Email };
            row.Id = parseInt(g && g.Id, 10) || 0;
            guardians.push(row);
        }
        const hhIn = body.household || {};
        const hh = {};
        HOUSEHOLD_COLS.forEach(([c, n]) => { hh[c] = clean(hhIn[c]).slice(0, n); });
        const hhAny = HOUSEHOLD_COLS.some(([c]) => hh[c]);

        // Where the first saved answers came from, when the form was opened filled in from our records.
        const riskSource = /^(records|staff)$/.test(clean(body.riskSource)) ? clean(body.riskSource) : 'staff';
        const riskAppId = parseInt(body.applicationId, 10) || 0;
        let risk = null;
        if (body.risk && typeof body.risk === 'object') {
            let current = {};
            try { current = riskRows([id])[0] || {}; } catch (err) { return { status: 500, error: err.message }; }
            risk = {};
            for (const c of RISK_COLS) {
                const v = clean(body.risk[c]);
                if (v && RISK_OPTIONS[c].indexOf(v) === -1 && v !== clean(current[c])) {
                    return { status: 400, error: 'Not an allowed answer for "' + RISK_FIELDS.find(f => f[0] === c)[1] + '": ' + v };
                }
                risk[c] = v;
            }
        }

        let sql = `SET NOCOUNT ON; SET XACT_ABORT ON;
BEGIN TRAN;
DECLARE @h INT = (SELECT HouseholdId FROM rptMasterEnrollment WHERE Id=${id});
IF NOT EXISTS (SELECT 1 FROM rptMasterEnrollment WHERE Id=${id}) THROW 50001, 'No child with that id.', 1;
IF @h IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dbo.Households WHERE Id=@h) SET @h = NULL;
`;
        if (guardians.length || hhAny) {
            sql += `IF @h IS NULL
BEGIN
    INSERT INTO dbo.Households (${HOUSEHOLD_COLS.map(([c]) => c).join(',')}, UpdatedBy) VALUES (${HOUSEHOLD_COLS.map(([c]) => txt(hh[c])).join(',')}, ${who});
    SET @h = CAST(SCOPE_IDENTITY() AS INT);
    UPDATE rptMasterEnrollment SET HouseholdId=@h WHERE Id=${id};
END
`;
        }
        // The address is only rewritten when the caller sent it, so a save of the guardians
        // alone can never blank the family's address.
        if (body.household && typeof body.household === 'object') {
            sql += `IF @h IS NOT NULL
    UPDATE dbo.Households SET ${HOUSEHOLD_COLS.map(([c]) => `${c}=${txt(hh[c])}`).join(',')}, UpdatedAt=SYSDATETIME(), UpdatedBy=${who} WHERE Id=@h;
`;
        }
        // Guardians: only when this child has a household (just created, or already).
        if (Array.isArray(body.guardians)) {
            const keep = guardians.filter(g => g.Id).map(g => g.Id);
            sql += `IF @h IS NOT NULL
BEGIN
    DELETE FROM dbo.Guardians WHERE HouseholdId=@h${keep.length ? ` AND Id NOT IN (${keep.join(',')})` : ''};
`;
            guardians.forEach((g, i) => {
                const sets = GUARDIAN_COLS.map(([c]) => `${c}=${txt(g[c])}`).join(',');
                const vals = GUARDIAN_COLS.map(([c]) => txt(g[c])).join(',');
                sql += g.Id
                    ? `    UPDATE dbo.Guardians SET SortOrder=${i + 1},${sets},UpdatedAt=SYSDATETIME(),UpdatedBy=${who} WHERE Id=${g.Id} AND HouseholdId=@h;
    IF @@ROWCOUNT = 0 THROW 50002, 'A parent/guardian on this form belongs to another family. Reload and try again.', 1;
`
                    : `    INSERT INTO dbo.Guardians (HouseholdId,SortOrder,${GUARDIAN_COLS.map(([c]) => c).join(',')},Source,UpdatedBy) VALUES (@h,${i + 1},${vals},N'staff',${who});
`;
            });
            sql += `END
`;
        }
        if (risk) {
            const any = RISK_COLS.some(c => risk[c]);
            sql += `IF EXISTS (SELECT 1 FROM dbo.ChildRiskFactors WHERE StudentId=${id})
    UPDATE dbo.ChildRiskFactors SET ${RISK_COLS.map(c => `${c}=${txt(risk[c])}`).join(',')}, UpdatedAt=SYSDATETIME(), UpdatedBy=${who} WHERE StudentId=${id};
${any ? `ELSE
    INSERT INTO dbo.ChildRiskFactors (StudentId,${RISK_COLS.join(',')},SourceApplicationId,Source,UpdatedBy) VALUES (${id},${RISK_COLS.map(c => txt(risk[c])).join(',')},${riskAppId || 'NULL'},N'${riskSource}',${who});
` : ''}`;
        }
        sql += `COMMIT;
SELECT 'FAMILY_SAVED=' + CAST(ISNULL(@h,0) AS VARCHAR(12));`;
        const r = runSQL(sql);
        if (!r.ok) return { status: 500, error: r.error };
        if (r.sqlError || !/FAMILY_SAVED=\d+/.test(r.data || '')) {
            const m = String(r.sqlError || '').match(/(No child with that id\.|A parent\/guardian on this form belongs to another family\. Reload and try again\.)/);
            return { status: m ? 409 : 500, error: m ? m[1] : 'The family details were not saved: ' + (r.sqlError || 'no confirmation from the database') };
        }
        return { ok: true, householdId: parseInt(r.data.match(/FAMILY_SAVED=(\d+)/)[1], 10) || 0 };
    }

    /* Put a child in a sibling's household (householdId), or give them their own copy of
       their current household (separate:true) so the two can differ. Nothing is deleted:
       a household left without children stays, unused. */
    function link(studentId, body, by) {
        const e = ensure();
        if (!e.ok) return { status: 500, error: 'The family tables are not available: ' + e.error };
        const id = parseInt(studentId, 10);
        if (!(id > 0)) return { status: 400, error: 'Which child?' };
        const who = esc(clean(by || 'unknown').slice(0, 100));
        let sql;
        if (body && body.separate) {
            sql = `SET NOCOUNT ON; SET XACT_ABORT ON;
BEGIN TRAN;
DECLARE @old INT = (SELECT HouseholdId FROM rptMasterEnrollment WHERE Id=${id});
IF @old IS NULL OR NOT EXISTS (SELECT 1 FROM dbo.Households WHERE Id=@old) THROW 50003, 'This child has no family record to separate from.', 1;
INSERT INTO dbo.Households (${HOUSEHOLD_COLS.map(([c]) => c).join(',')}, UpdatedBy)
    SELECT ${HOUSEHOLD_COLS.map(([c]) => c).join(',')}, ${who} FROM dbo.Households WHERE Id=@old;
DECLARE @new INT = CAST(SCOPE_IDENTITY() AS INT);
INSERT INTO dbo.Guardians (HouseholdId,SortOrder,${GUARDIAN_COLS.map(([c]) => c).join(',')},Source,UpdatedBy)
    SELECT @new,SortOrder,${GUARDIAN_COLS.map(([c]) => c).join(',')},Source,${who} FROM dbo.Guardians WHERE HouseholdId=@old;
UPDATE rptMasterEnrollment SET HouseholdId=@new WHERE Id=${id};
COMMIT;
SELECT 'FAMILY_LINKED=' + CAST(@new AS VARCHAR(12));`;
        } else {
            const hid = parseInt(body && body.householdId, 10);
            if (!(hid > 0)) return { status: 400, error: 'Which family?' };
            sql = `SET NOCOUNT ON;
IF NOT EXISTS (SELECT 1 FROM dbo.Households WHERE Id=${hid}) THROW 50004, 'That family record no longer exists. Reload and try again.', 1;
UPDATE rptMasterEnrollment SET HouseholdId=${hid} WHERE Id=${id};
IF @@ROWCOUNT = 0 THROW 50001, 'No child with that id.', 1;
SELECT 'FAMILY_LINKED=${hid}';`;
        }
        const r = runSQL(sql);
        if (!r.ok) return { status: 500, error: r.error };
        if (r.sqlError || !/FAMILY_LINKED=\d+/.test(r.data || '')) {
            const m = String(r.sqlError || '').match(/(This child has no family record to separate from\.|That family record no longer exists\. Reload and try again\.|No child with that id\.)/);
            return { status: m ? 409 : 500, error: m ? m[1] : 'Not changed: ' + (r.sqlError || 'no confirmation from the database') };
        }
        return { ok: true, householdId: parseInt(r.data.match(/FAMILY_LINKED=(\d+)/)[1], 10) || 0 };
    }

    /* ── From the application into the family record ──────────────────────────────── */
    const APP_FULL_COLS = ['Id', 'FirstName', 'LastName', 'Email', 'Phone', 'Address', 'City', 'Zip', 'HomeLanguage',
        'ChildName', 'ChildBirthDate'].concat(RISK_COLS);
    function applicationsFull(ids) {
        const out = [];
        const list = Array.from(new Set(ids.map(n => parseInt(n, 10)).filter(n => n > 0)));
        // In small batches: an application row is long, and one read carries a bounded payload.
        for (let i = 0; i < list.length; i += 30) {
            const part = list.slice(i, i + 30);
            rows(`SELECT ${APP_FULL_COLS.map(c => c === 'Id' ? 'Id' : `ISNULL(CAST(${c} AS NVARCHAR(500)),'') AS ${c}`).join(', ')},
                         ISNULL(CONVERT(NVARCHAR(10), SubmittedAt, 23),'') AS SubmittedAt
                  FROM PreEnrollment WHERE Id IN (${part.join(',')})`, 'the applications').forEach(r => out.push(r));
        }
        return out;
    }
    const guardianFromApp = a => ({
        FirstName: clean(a.FirstName), LastName: clean(a.LastName), Relationship: '', Phone: clean(a.Phone),
        Email: clean(a.Email), Employer: '', WorkPhone: '',
        Language: /^yes$/i.test(clean(a.NonEnglishHome)) ? clean(a.HomeLanguage) : '',
        TranslatorNeeded: /^yes$/i.test(clean(a.NonEnglishHome)) ? 'Yes' : '', Source: 'application'
    });
    const householdFromApp = a => ({ Address: clean(a.Address), City: clean(a.City), State: '', Zip: clean(a.Zip) });

    /* The SQL that writes one family group: create the household (or reuse one), add its
       guardians when it has none, point every child at it, and add each child's risk row
       when they have none. One transaction per family. */
    function groupSql(group, by) {
        const who = esc(clean(by || 'backfill').slice(0, 100));
        let sql = `SET NOCOUNT ON; SET XACT_ABORT ON;
BEGIN TRAN;
DECLARE @h INT = ${group.householdId ? parseInt(group.householdId, 10) : 'NULL'};
IF @h IS NULL
BEGIN
    INSERT INTO dbo.Households (${HOUSEHOLD_COLS.map(([c]) => c).join(',')}, UpdatedBy) VALUES (${HOUSEHOLD_COLS.map(([c]) => txt((group.household || {})[c])).join(',')}, ${who});
    SET @h = CAST(SCOPE_IDENTITY() AS INT);
END
`;
        if ((group.guardians || []).length) {
            sql += `IF NOT EXISTS (SELECT 1 FROM dbo.Guardians WHERE HouseholdId=@h)
BEGIN
${group.guardians.map((g, i) => `    INSERT INTO dbo.Guardians (HouseholdId,SortOrder,${GUARDIAN_COLS.map(([c]) => c).join(',')},Source,UpdatedBy) VALUES (@h,${i + 1},${GUARDIAN_COLS.map(([c]) => txt(g[c])).join(',')},${txt(g.Source)},${who});`).join('\n')}
END
`;
        }
        group.children.forEach(ch => {
            sql += `UPDATE rptMasterEnrollment SET HouseholdId=@h WHERE Id=${parseInt(ch.id, 10)} AND HouseholdId IS NULL;\n`;
            if (ch.risk) {
                sql += `IF NOT EXISTS (SELECT 1 FROM dbo.ChildRiskFactors WHERE StudentId=${parseInt(ch.id, 10)})
    INSERT INTO dbo.ChildRiskFactors (StudentId,${RISK_COLS.join(',')},SourceApplicationId,AppliedAt,Source,UpdatedBy)
    VALUES (${parseInt(ch.id, 10)},${RISK_COLS.map(c => txt(ch.risk[c])).join(',')},${parseInt(ch.risk.applicationId, 10) || 'NULL'},${txt(ch.risk.appliedAt)},${txt(ch.risk.source || 'application')},${who});
`;
            }
        });
        sql += `COMMIT;
SELECT 'FAMILY_GROUP=' + CAST(@h AS VARCHAR(12));`;
        return sql;
    }
    function runGroup(group, by) {
        const r = runSQL(groupSql(group, by));
        if (!r.ok) return { ok: false, error: r.error };
        if (r.sqlError || !/FAMILY_GROUP=\d+/.test(r.data || '')) return { ok: false, error: r.sqlError || 'no confirmation from the database' };
        return { ok: true, householdId: parseInt(r.data.match(/FAMILY_GROUP=(\d+)/)[1], 10) };
    }
    const riskFromApp = a => {
        const r = { applicationId: a.Id, appliedAt: clean(a.SubmittedAt).slice(0, 10) };
        RISK_COLS.forEach(c => { r[c] = normAnswer(c, a[c]); });
        return r;
    };
    // An existing household whose guardian shares this contact (email, else phone), or 0.
    function householdByContact(key) {
        if (!key) return 0;
        const gs = rows(`SELECT HouseholdId, ISNULL(Email,'') AS Email, ISNULL(Phone,'') AS Phone FROM dbo.Guardians
                         WHERE NULLIF(LTRIM(RTRIM(ISNULL(Email,''))),'') IS NOT NULL OR NULLIF(LTRIM(RTRIM(ISNULL(Phone,''))),'') IS NOT NULL`, 'the guardians');
        const hit = gs.find(g => contactKey(g) === key);
        return hit ? parseInt(hit.HouseholdId, 10) : 0;
    }

    /* A child just enrolled from the waiting list: copy the application into the family
       record. A sibling already here with the same parent email or phone means the same
       family, so the child joins that household instead of duplicating the parents. Never
       throws; returns { ok } or { ok:false, error } for the caller to log. */
    function adoptApplication(studentId, applicationId, by) {
        try {
            const e = ensure();
            if (!e.ok) return { ok: false, error: e.error };
            const id = parseInt(studentId, 10), appId = parseInt(applicationId, 10);
            if (!(id > 0) || !(appId > 0)) return { ok: false, error: 'missing ids' };
            const app = applicationsFull([appId])[0];
            if (!app) return { ok: false, error: 'application ' + appId + ' not found' };
            const kid = rows(`SELECT ISNULL(HouseholdId,0) AS HouseholdId FROM rptMasterEnrollment WHERE Id=${id}`, 'the child')[0];
            if (!kid) return { ok: false, error: 'child ' + id + ' not found' };
            const g = guardianFromApp(app);
            const existing = parseInt(kid.HouseholdId, 10) || householdByContact(contactKey(g));
            const hasName = !!(g.FirstName || g.LastName);
            const r = runGroup({
                householdId: existing || 0, household: householdFromApp(app),
                guardians: hasName ? [g] : [],
                children: [{ id, risk: riskFromApp(app) }]
            }, by);
            return r.ok ? { ok: true, householdId: r.householdId, joined: !!existing } : r;
        } catch (err) { return { ok: false, error: err.message }; }
    }

    /* ── The one-time backfill for children already enrolled ──────────────────────────
       plan()  : what would be written, child by child, and nothing is written.
       applyPlan(confirmIds): writes it. Certain matches always; a child whose only source
       is an uncertain application match (tiers 3-5) only when their id is in confirmIds.
       Children who already have a household keep it; children who already have risk
       answers keep them. Safe to run again: it only fills gaps. */
    function interviewGuardians(studentIds) {
        const jv = k => `CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.${k}') END`;
        const keys = ['relationship', 'parent1Name', 'parent1Phone', 'parent1Email', 'parent1Address', 'parent1City', 'parent1State',
            'parent1Zip', 'parent1Employer', 'parent1WorkPhone', 'parent1Language', 'parent1Translator', 'parent2NA', 'parent2Name',
            'parent2Phone', 'parent2Email', 'parent2Employer', 'parent2WorkPhone', 'parent2Language', 'parent2Translator'];
        const list = rows(`SELECT x.* FROM (
                SELECT pi.StudentId, ${keys.map(k => `ISNULL(${jv(k)},'') AS ${k}`).join(', ')},
                       ROW_NUMBER() OVER (PARTITION BY pi.StudentId ORDER BY ${PI_INTERVIEW_ORDER}) AS rn
                FROM ParentInterviews pi
                WHERE pi.StudentId IN (${idList(studentIds)})
                  AND NULLIF(LTRIM(RTRIM(${jv('parent1Name')})), N'') IS NOT NULL
            ) x WHERE x.rn = 1`, 'the Parent Interviews');
        const out = {};
        list.forEach(v => {
            const g = [];
            const g1 = splitName(v.parent1Name);
            g.push(Object.assign(g1, { Relationship: clean(v.relationship), Phone: clean(v.parent1Phone), Email: clean(v.parent1Email),
                Employer: clean(v.parent1Employer), WorkPhone: clean(v.parent1WorkPhone), Language: clean(v.parent1Language),
                TranslatorNeeded: normAnswer('x', v.parent1Translator) === 'Yes' ? 'Yes' : '', Source: 'parent interview' }));
            if (clean(v.parent2Name) && !/^(true|1)$/i.test(clean(v.parent2NA))) {
                g.push(Object.assign(splitName(v.parent2Name), { Relationship: '', Phone: clean(v.parent2Phone), Email: clean(v.parent2Email),
                    Employer: clean(v.parent2Employer), WorkPhone: clean(v.parent2WorkPhone), Language: clean(v.parent2Language),
                    TranslatorNeeded: normAnswer('x', v.parent2Translator) === 'Yes' ? 'Yes' : '', Source: 'parent interview' }));
            }
            out[String(v.StudentId)] = { guardians: g,
                household: { Address: clean(v.parent1Address), City: clean(v.parent1City), State: clean(v.parent1State), Zip: clean(v.parent1Zip) } };
        });
        return out;
    }

    // An existing household whose guardian has exactly this name (any case/punctuation), or 0.
    function householdByName(name) {
        const want = normName(name);
        if (!want || want.length < 3) return 0;
        const gs = rows(`SELECT HouseholdId, ISNULL(FirstName,'') AS FirstName, ISNULL(LastName,'') AS LastName FROM dbo.Guardians`, 'the guardians');
        const hit = gs.find(g => normName(fullName(g)) === want);
        return hit ? parseInt(hit.HouseholdId, 10) : 0;
    }
    // The newest permission slip's typed parent name for one child ('' when none).
    function slipParentName(studentId) {
        const r = rows(`SELECT TOP 1 ISNULL(ParentName,'') AS ParentName, ISNULL(ParentSignature,'') AS ParentSignature
                        FROM PermissionSlips WHERE StudentId=${parseInt(studentId, 10)}
                        ORDER BY ISNULL(UpdatedAt, CreatedAt) DESC, Id DESC`, 'the permission slip')[0];
        if (!r) return '';
        const n = clean(r.ParentName) || (/^data:/i.test(clean(r.ParentSignature)) ? '' : clean(r.ParentSignature));
        return n.length >= 3 && /[a-z]/i.test(n) && !/^(n\/?a|none|parent|guardian|mom|dad|test)$/i.test(n) ? n : '';
    }

    /* The parent named on each child's newest permission slip, for many children in one read:
       { [studentId]: guardian }. Same name checks as slipParentName(). A slip names only the
       parent, so the guardian carries no phone, email or address; it is the last place we
       look, after the Parent Interview and the application. */
    function slipGuardians(studentIds) {
        const list = rows(`SELECT x.StudentId, x.ParentName, x.ParentSignature FROM (
                SELECT StudentId, ISNULL(ParentName,'') AS ParentName, ISNULL(CAST(ParentSignature AS NVARCHAR(300)),'') AS ParentSignature,
                       ROW_NUMBER() OVER (PARTITION BY StudentId ORDER BY ISNULL(UpdatedAt, CreatedAt) DESC, Id DESC) AS rn
                FROM PermissionSlips WHERE StudentId IN (${idList(studentIds)})
            ) x WHERE x.rn = 1`, 'the permission slips');
        const out = {};
        list.forEach(r => {
            const n = clean(r.ParentName) || (/^data:/i.test(clean(r.ParentSignature)) ? '' : clean(r.ParentSignature));
            if (!(n.length >= 3 && /[a-z]/i.test(n) && !/^(n\/?a|none|parent|guardian|mom|dad|test)$/i.test(n))) return;
            out[String(r.StudentId)] = Object.assign(splitName(n), { Relationship: '', Phone: '', Email: '', Employer: '', WorkPhone: '',
                Language: '', TranslatorNeeded: '', Source: 'permission slip' });
        });
        return out;
    }

    /* A form staff (or a parent) just saved about this child: copy what it says into the
       family record WHERE THE FAMILY RECORD IS BLANK. The family record is the source of
       truth; a form only fills its gaps, never overwrites it.
         form 'interview'  parents, contact details, address, and the risk answers
                           (read through the same rules the Weighted Eligibility form uses)
         form 'slip'       the parent's name, only when the child has no parent on file
       A child with no family yet joins a sibling's household when the parent's email,
       phone or name already belongs to one. Also fills a blank home language on the
       enrollment row from the interview. Never throws: { ok, changed } or { ok:false, error }. */
    function fillFromForms(studentId, form, by) {
        try {
            const e = ensure();
            if (!e.ok) return { ok: false, error: e.error };
            const id = parseInt(studentId, 10);
            if (!(id > 0)) return { ok: false, error: 'missing id' };
            const who = esc(clean(by || 'form').slice(0, 100));
            const kid = rows(`SELECT ISNULL(HouseholdId,0) AS HouseholdId FROM rptMasterEnrollment WHERE Id=${id}`, 'the child')[0];
            if (!kid) return { ok: false, error: 'child ' + id + ' not found' };
            let hid = parseInt(kid.HouseholdId, 10) || 0;
            if (hid && !rows(`SELECT Id FROM dbo.Households WHERE Id=${hid}`, 'the household').length) hid = 0;
            const have = hid ? guardianRows([hid]) : [];

            let incoming = [], household = null, source = '';
            if (form === 'interview') {
                const iv = interviewGuardians([id])[String(id)];
                if (iv) { incoming = iv.guardians; household = iv.household; source = 'parent interview'; }
            } else if (form === 'slip' && !have.length) {
                const n = slipParentName(id);
                if (n) { incoming = [Object.assign(splitName(n), { Source: 'permission slip' })]; source = 'permission slip'; }
            }

            let sql = `SET NOCOUNT ON; SET XACT_ABORT ON;
BEGIN TRAN;
DECLARE @h INT = ${hid || 'NULL'};
`;
            let changed = 0;
            const col = (g, c, n) => clean(g[c]).slice(0, n);

            if (incoming.length && !have.length) {
                // No parent on file: join a sibling's family if this parent is already known.
                const join = hid ? 0 : (householdByContact(contactKey(incoming[0])) || householdByName(fullName(incoming[0])));
                if (join) {
                    sql += `SET @h = ${join};\nUPDATE rptMasterEnrollment SET HouseholdId=@h WHERE Id=${id};\n`;
                    changed++;
                } else {
                    const hh = household || {};
                    sql += `IF @h IS NULL
BEGIN
    INSERT INTO dbo.Households (${HOUSEHOLD_COLS.map(([c]) => c).join(',')}, UpdatedBy) VALUES (${HOUSEHOLD_COLS.map(([c, n]) => txt(clean(hh[c]).slice(0, n))).join(',')}, ${who});
    SET @h = CAST(SCOPE_IDENTITY() AS INT);
    UPDATE rptMasterEnrollment SET HouseholdId=@h WHERE Id=${id};
END
`;
                    // A joined family already has its parents; a new or empty one gets these.
                    sql += `IF NOT EXISTS (SELECT 1 FROM dbo.Guardians WHERE HouseholdId=@h)
BEGIN
${incoming.slice(0, MAX_GUARDIANS).map((g, i) => `    INSERT INTO dbo.Guardians (HouseholdId,SortOrder,${GUARDIAN_COLS.map(([c]) => c).join(',')},Source,UpdatedBy) VALUES (@h,${i + 1},${GUARDIAN_COLS.map(([c, n]) => txt(col(g, c, n))).join(',')},${txt(source)},${who});`).join('\n')}
END
`;
                    changed++;
                }
            } else if (incoming.length && have.length) {
                // Parents on file: fill their blank details, and add a parent the form names
                // who is not on file yet (up to the limit). Nobody is renamed or removed.
                let next = have.reduce((m, g) => Math.max(m, parseInt(g.SortOrder, 10) || 0), 0);
                let count = have.length;
                incoming.forEach(g => {
                    const same = have.find(x => normName(fullName(x)) === normName(fullName(g)));
                    if (same) {
                        const sets = GUARDIAN_COLS.filter(([c]) => c !== 'FirstName' && c !== 'LastName' && !clean(same[c]) && clean(g[c]))
                            .map(([c, n]) => `${c}=${txt(col(g, c, n))}`);
                        if (sets.length) {
                            sql += `UPDATE dbo.Guardians SET ${sets.join(',')},UpdatedAt=SYSDATETIME(),UpdatedBy=${who} WHERE Id=${parseInt(same.Id, 10)};\n`;
                            changed++;
                        }
                    } else if (count < MAX_GUARDIANS && (clean(g.FirstName) || clean(g.LastName))) {
                        next++; count++;
                        sql += `INSERT INTO dbo.Guardians (HouseholdId,SortOrder,${GUARDIAN_COLS.map(([c]) => c).join(',')},Source,UpdatedBy) VALUES (@h,${next},${GUARDIAN_COLS.map(([c, n]) => txt(col(g, c, n))).join(',')},${txt(source)},${who});\n`;
                        changed++;
                    }
                });
            }
            // The address: blank parts only.
            if (household && HOUSEHOLD_COLS.some(([c]) => clean(household[c]))) {
                const sets = HOUSEHOLD_COLS.filter(([c]) => clean(household[c]))
                    .map(([c, n]) => `${c}=CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(${c},''))),'') IS NULL THEN ${txt(clean(household[c]).slice(0, n))} ELSE ${c} END`);
                sql += `IF @h IS NOT NULL UPDATE dbo.Households SET ${sets.join(',')},UpdatedAt=SYSDATETIME(),UpdatedBy=${who} WHERE Id=@h;\n`;
            }

            // Risk answers, from the same records and rules as the Weighted Eligibility form.
            if (form === 'interview' && typeof suggestRiskAnswers === 'function') {
                const s = suggestRiskAnswers([id])[String(id)];
                const ans = s ? s.answers : {};
                const known = RISK_COLS.filter(c => clean(ans[c]));
                if (known.length) {
                    sql += `IF EXISTS (SELECT 1 FROM dbo.ChildRiskFactors WHERE StudentId=${id})
    UPDATE dbo.ChildRiskFactors SET ${known.map(c => `${c}=CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(${c},''))),'') IS NULL THEN ${txt(clean(ans[c]).slice(0, 50))} ELSE ${c} END`).join(',')},UpdatedAt=SYSDATETIME(),UpdatedBy=${who} WHERE StudentId=${id};
ELSE
    INSERT INTO dbo.ChildRiskFactors (StudentId,${RISK_COLS.join(',')},SourceApplicationId,Source,UpdatedBy) VALUES (${id},${RISK_COLS.map(c => txt(clean(ans[c]).slice(0, 50))).join(',')},${parseInt(s.applicationId, 10) || 'NULL'},N'records',${who});
`;
                    changed++;
                }
                // The enrollment row's home language, when it is blank and the interview names one.
                const lang = clean(((incoming[0] || {}).Language) || '');
                if (lang) {
                    // Cut to the column's own size so a long answer cannot fail the whole save.
                    const room = `CASE WHEN COL_LENGTH('rptMasterEnrollment','HomeLanguage') < 0 THEN 4000 ELSE COL_LENGTH('rptMasterEnrollment','HomeLanguage')/2 END`;
                    sql += `UPDATE rptMasterEnrollment SET HomeLanguage=LEFT(${txt(lang.slice(0, 50))}, ${room}) WHERE Id=${id} AND NULLIF(LTRIM(RTRIM(ISNULL(HomeLanguage,''))),'') IS NULL;\n`;
                }
            }
            if (!changed && !household) return { ok: true, changed: 0 };
            sql += `COMMIT;
SELECT 'FAMILY_FILLED=' + CAST(ISNULL(@h,0) AS VARCHAR(12));`;
            const r = runSQL(sql);
            if (!r.ok) return { ok: false, error: r.error };
            if (r.sqlError || !/FAMILY_FILLED=\d+/.test(r.data || '')) return { ok: false, error: r.sqlError || 'no confirmation from the database' };
            return { ok: true, changed, householdId: parseInt(r.data.match(/FAMILY_FILLED=(\d+)/)[1], 10) || 0 };
        } catch (err) { return { ok: false, error: err.message }; }
    }

    function plan() {
        const e = ensure();
        if (!e.ok) return { status: 500, error: 'The family tables are not available: ' + e.error };
        try {
            const kids = rows(`SELECT Id, ISNULL(First_Name,'') AS First_Name, ISNULL(Last_Name,'') AS Last_Name,
                                      ISNULL(Birth_date,'') AS Birth_date, ISNULL(PreEnrollmentId,0) AS PreEnrollmentId,
                                      ISNULL(HouseholdId,0) AS HouseholdId, ISNULL(CAST(Active AS NVARCHAR(10)),'') AS Active,
                                      ISNULL(PFA_PI_na,'') AS Program
                               FROM rptMasterEnrollment ORDER BY Last_Name, First_Name`, 'the children');
            const apps = rows(`SELECT Id, ISNULL(ChildName,'') AS ChildName, ISNULL(ChildBirthDate,'') AS ChildBirthDate,
                                      ISNULL(FirstName,'') AS FirstName, ISNULL(LastName,'') AS LastName
                               FROM PreEnrollment`, 'the applications');
            const haveRisk = new Set(rows(`SELECT StudentId FROM dbo.ChildRiskFactors`, 'the risk answers').map(r => String(r.StudentId)));
            const ivw = interviewGuardians(kids.map(k => k.Id));
            const slips = slipGuardians(kids.map(k => k.Id));
            const matches = {};
            kids.forEach(k => { matches[String(k.Id)] = matchApplication(k, apps, parseDate); });
            const full = {};
            applicationsFull(Object.values(matches).filter(Boolean).map(m => m.app.Id)).forEach(a => { full[String(a.Id)] = a; });
            // The answers exactly as the Weighted Eligibility form reads them: application,
            // enrollment row and Parent Interview together.
            const recRisk = typeof suggestRiskAnswers === 'function' ? suggestRiskAnswers(kids.map(k => k.Id)) : {};
            // Existing households' contact keys, so a sibling already set up is joined, not duplicated.
            const known = {};
            rows(`SELECT g.HouseholdId, ISNULL(g.Email,'') AS Email, ISNULL(g.Phone,'') AS Phone FROM dbo.Guardians g`, 'the guardians')
                .forEach(g => { const key = contactKey(g); if (key && !known[key]) known[key] = parseInt(g.HouseholdId, 10); });

            const children = kids.map(k => {
                const m = matches[String(k.Id)];
                const app = m ? full[String(m.app.Id)] : null;
                const iv = ivw[String(k.Id)];
                const certain = !!m && m.tier <= 2;
                const appGuardian = app ? guardianFromApp(app) : null;
                const appHasName = !!(appGuardian && (appGuardian.FirstName || appGuardian.LastName));
                // The permission slip is the last resort, only when nothing else names a parent.
                const slip = (!iv && !appHasName) ? slips[String(k.Id)] : null;
                const proposed = iv ? iv.guardians : (appHasName ? [appGuardian] : (slip ? [slip] : []));
                const addr = iv && (iv.household.Address || iv.household.City) ? iv.household : (app ? householdFromApp(app) : null);
                return {
                    id: k.Id, name: (clean(k.First_Name) + ' ' + clean(k.Last_Name)).trim(),
                    active: /^yes$/i.test(clean(k.Active)), program: clean(k.Program),
                    householdId: parseInt(k.HouseholdId, 10) || 0, hasRisk: haveRisk.has(String(k.Id)),
                    application: app ? { id: app.Id, tier: m.tier, how: TIER_LABEL[m.tier], childName: clean(app.ChildName),
                        birthDate: clean(app.ChildBirthDate), parent: fullName(appGuardian), submittedAt: clean(app.SubmittedAt) } : null,
                    guardianSource: iv ? 'parent interview' : (appHasName ? 'application' : (slip ? 'permission slip' : '')),
                    /* The interview is keyed to the child, so it is always certain; parents taken from
                       an application only at tiers 1-2. The answers follow the Weighted Eligibility
                       form's own matching, which the program already relies on, so they need no
                       separate confirmation. */
                    needsConfirm: !!app && !certain && !iv && appHasName,
                    _guardians: proposed, _ivGuardians: iv ? iv.guardians : [], _household: addr, _ivHousehold: iv ? iv.household : null,
                    _risk: (() => {
                        const s = recRisk[String(k.Id)];
                        if (s && RISK_COLS.some(c => s.answers[c])) {
                            const r = { applicationId: s.applicationId || 0, appliedAt: app ? clean(app.SubmittedAt).slice(0, 10) : '', source: 'records' };
                            RISK_COLS.forEach(c => { r[c] = s.answers[c] || ''; });
                            return r;
                        }
                        return app ? riskFromApp(app) : null;
                    })(),
                    riskSources: (recRisk[String(k.Id)] || {}).sources || [],
                    _key: contactKey(proposed[0] || {}) || (app ? 'app:' + app.Id : 'child:' + k.Id)
                };
            });
            // Siblings: children whose first guardian shares an email or phone are one family.
            const byKey = {};
            children.forEach(c => { (byKey[c._key] = byKey[c._key] || []).push(c); });
            children.forEach(c => {
                const sib = byKey[c._key].filter(x => x !== c);
                c.siblings = sib.map(x => x.name);
                const existing = c.householdId || (sib.find(x => x.householdId) || {}).householdId || known[c._key] || 0;
                c.joinsHouseholdId = c.householdId ? 0 : existing;
                const parentWork = !c.householdId && c._guardians.length;
                const riskWork = !c.hasRisk && !!c._risk;
                c.action = c.householdId && c.hasRisk ? 'already done'
                    : (!parentWork && !riskWork) ? (c.householdId ? 'already done' : 'nothing found')
                    : [parentWork ? (existing ? 'join a sibling\u2019s family' : 'add parents') : '', riskWork ? 'add answers' : '']
                        .filter(Boolean).join(' + ');
                c.proposedParents = c._guardians.map(fullName).join(', ');
            });
            const summary = {
                children: children.length,
                certain: children.filter(c => c.action !== 'already done' && c.action !== 'nothing found' && !c.needsConfirm).length,
                needsConfirm: children.filter(c => c.needsConfirm && c.action !== 'already done').length,
                nothingFound: children.filter(c => c.action === 'nothing found').length,
                alreadyDone: children.filter(c => c.action === 'already done').length,
            };
            return { ok: true, summary, children };
        } catch (err) { return { status: 500, error: err.message }; }
    }

    function applyPlan(confirmIds, by) {
        const p = plan();
        if (p.error) return p;
        const confirmed = new Set((confirmIds || []).map(n => String(parseInt(n, 10))));
        // What each child may contribute: an unconfirmed uncertain application contributes nothing.
        p.children.forEach(c => {
            const useApp = !c.needsConfirm || confirmed.has(String(c.id));
            c._useGuardians = c._ivGuardians.length ? c._ivGuardians : (useApp ? c._guardians : []);
            c._useHousehold = c._ivHousehold && (c._ivHousehold.Address || c._ivHousehold.City) ? c._ivHousehold : (useApp ? c._household : null);
            c._useRisk = !c.hasRisk ? c._risk : null;
        });
        const groups = {};
        p.children.forEach(c => {
            if (c.householdId) {
                if (c._useRisk) (groups['own:' + c.id] = { householdId: c.householdId, guardians: [], children: [] }).children.push({ id: c.id, risk: c._useRisk });
                return;
            }
            if (!c._useGuardians.length && !c._useRisk) return;
            const key = c._useGuardians.length ? c._key : 'solo:' + c.id;
            const g = groups[key] = groups[key] || { householdId: 0, household: null, guardians: [], children: [] };
            if (!g.householdId && c.joinsHouseholdId) g.householdId = c.joinsHouseholdId;
            if (!g.guardians.length && c._useGuardians.length) g.guardians = c._useGuardians;
            if (!g.household && c._useHousehold) g.household = c._useHousehold;
            g.children.push({ id: c.id, risk: c._useRisk });
        });
        // A child with risk answers but no parents still gets a household only when there is
        // something to put in it; otherwise only the risk row is written.
        const done = { families: 0, children: 0, riskRows: 0, errors: [] };
        Object.keys(groups).forEach(key => {
            const g = groups[key];
            if (!g.householdId && !g.guardians.length && !(g.household && (g.household.Address || g.household.City))) {
                // Nothing for a household: write the risk rows on their own.
                g.children.forEach(ch => {
                    if (!ch.risk) return;
                    const r = runSQL(`SET NOCOUNT ON;
IF NOT EXISTS (SELECT 1 FROM dbo.ChildRiskFactors WHERE StudentId=${parseInt(ch.id, 10)})
    INSERT INTO dbo.ChildRiskFactors (StudentId,${RISK_COLS.join(',')},SourceApplicationId,AppliedAt,Source,UpdatedBy)
    VALUES (${parseInt(ch.id, 10)},${RISK_COLS.map(c => txt(ch.risk[c])).join(',')},${parseInt(ch.risk.applicationId, 10) || 'NULL'},${txt(ch.risk.appliedAt)},${txt(ch.risk.source || 'application')},${esc(clean(by || 'backfill').slice(0, 100))});
SELECT 'RISK_OK=1';`);
                    if (r.ok && !r.sqlError && /RISK_OK=1/.test(r.data || '')) done.riskRows++;
                    else done.errors.push('Child ' + ch.id + ': ' + (r.error || r.sqlError || 'not confirmed'));
                });
                return;
            }
            const r = runGroup(g, by);
            if (!r.ok) { done.errors.push('Family of child ' + g.children.map(c => c.id).join(', ') + ': ' + r.error); return; }
            if (!g.householdId) done.families++;
            done.children += g.children.length;
            done.riskRows += g.children.filter(c => c.risk).length;
        });
        return { ok: done.errors.length === 0, done, errors: done.errors };
    }

    /* The plan without the private working fields, for the browser. */
    function publicPlan() {
        const p = plan();
        if (p.error) return p;
        return { ok: true, summary: p.summary, children: p.children.map(c => {
            const o = {};
            Object.keys(c).forEach(k => { if (k.charAt(0) !== '_') o[k] = c[k]; });
            return o;
        }) };
    }

    return { ensure, read, households, forChildren, intakeShape, intakeFor, guardianNames, save, link,
        adoptApplication, fillFromForms, plan: publicPlan, applyPlan, RISK_FIELDS, RISK_COLS };
};
module.exports.RISK_FIELDS = RISK_FIELDS;
module.exports.RISK_COLS = RISK_COLS;
module.exports.matchApplication = matchApplication;
module.exports.contactKey = contactKey;
module.exports.splitName = splitName;
module.exports.normAnswer = normAnswer;
module.exports.ENSURE_SQL = ENSURE_SQL;
