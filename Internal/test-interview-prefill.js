/* Pins the pre-enrollment -> Parent Interview crosswalk (PI_INTERVIEW_PREFILL) to the
   counts in Plans/Preenrollment-Interview-Plan.html, and to the rule that a carried
   answer never says more than the family told us.  Run: node Internal/test-interview-prefill.js */
const S = require('./pi-interview-schema.js');

let fails = 0;
function check(name, got, want) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) { fails++; console.log('FAIL ' + name + ': got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)); }
    else console.log('ok   ' + name);
}

// The typical family the plan's counts describe: one child, English at home, two
// parents, no public benefits, every risk question No.
const enr = { First_Name: 'Test', Last_Name: 'Child', IEP: 'No', Military: 'No', Category: '' };
const base = {
    found: true, ParentFirst: 'Madison', ParentLast: 'Parris', Phone: '3145550100', Email: 'm@example.com',
    Address: '1 Main St', City: 'Millstadt', Zip: '62260', HouseholdIncome: '42000', HouseholdSize: '4',
    PublicBenefits: '', HomeLanguage: '', LivingSituation: 'Both Parents',
    Homeless: 'No', FosterAdopted: 'No', IEP: 'No', EarlyIntervention: 'No', AbuseHistory: 'No',
    MentalIllness: 'No', DcfsInvolvement: 'No', SubstanceAbuse: 'No', CaregiverOther: 'No',
    FamilyDeath: 'No', LowBirthWeight: 'No', ParentIncarcerated: 'No', TeenParent: 'No',
    NoHSDiploma: 'No', BornOutsideUS: 'No', NonEnglishHome: 'No', ActiveMilitary: 'No',
    ScreeningDelayNoEi: 'No', ParentEll: 'No', IncomeBelow50Fpl: 'No', Notes: ''
};
const newAnswers = {
    ChildNickname: 'Rae', HowHeard: 'Friend or family', PregnancyIssue: 'No', FeedingDifficulty: 'No',
    Respirator: 'No', Medications: 'No', HearingProblem: 'No', VisionProblem: 'No',
    DevelopmentalConcern: 'No', InChildCare: 'No', PlaysWithOthers: 'Yes', EnoughToEat: 'Yes',
    FreshFoodAccess: 'Yes', Transportation: 'Yes', ParentStudent: 'No', CurrentPregnancy: 'No'
};
const PAGE_SET = 2;   // childFullName + childDob are set by the page from the enrollment row
const yesnoIds = [];
S.PI_INTERVIEW_SCHEMA.forEach(s => s.fields.forEach(f => { if (f.type === 'yesno') yesnoIds.push(f.id); }));
const total = S.PI_INTERVIEW_SCHEMA.reduce((n, s) => n + s.fields.length, 0);

const older = S.interviewFormDataFromRecords(enr, base);           // application before Dec 2026
const fresh = S.interviewFormDataFromRecords(enr, Object.assign({}, base, newAnswers));
const yn = fd => yesnoIds.filter(id => fd[id] !== undefined).length;

check('schema has 127 fields', total, 127);
check('schema has 28 yes/no questions', yesnoIds.length, 28);
check('older application: 22 of 127 filled (Phase 1)', Object.keys(older.formData).length + PAGE_SET, 22);
check('older application: 8 of 28 yes/no answered', yn(older.formData), 8);
check('new application: 38 of 127 filled (Phase 2)', Object.keys(fresh.formData).length + PAGE_SET, 38);
check('new application: 22 of 28 yes/no answered', yn(fresh.formData), 22);

// A carried No really is the family's No; English comes from "no other language".
check('English at home -> parent1Language', fresh.formData.parent1Language, 'English');
check('English, not learning English -> no translator', fresh.formData.parent1Translator, 'No');
check('No to drugs carries as No', fresh.formData.drugAlcohol, 'No');

// The application asks a BROADER question: only its No may carry.
const broaderYes = S.interviewFormDataFromRecords(enr, Object.assign({}, base,
    { DcfsInvolvement: 'Yes', MentalIllness: 'Yes', BornOutsideUS: 'Yes' })).formData;
check('past DCFS involvement is NOT "currently receiving DCFS services"', broaderYes.dcfs, undefined);
check('household illness is NOT a caregiver illness', broaderYes.caregiverIllness, undefined);
check('born outside the US is NOT recently immigrated', broaderYes.immigrated, undefined);

// The application asks a NARROWER question: only its Yes may carry.
check('No to abuse/neglect leaves the trauma question open', fresh.formData.trauma, undefined);
check('No to a recent death leaves the family-death question open', fresh.formData.familyDeath, undefined);

// Derived answers from questions the application already asks.
const derived = S.interviewFormDataFromRecords(enr, Object.assign({}, base, newAnswers, {
    LowBirthWeight: 'Yes', ScreeningDelayNoEi: 'Yes', NoHSDiploma: 'Yes', CaregiverOther: 'Yes',
    PublicBenefits: 'WIC, Medicaid', Siblings: 'Ava Parris~2022-03-01;Leo Parris~'
})).formData;
check('low birth weight -> pregnancy/birth problem Yes', derived.pregnancyIssue, 'Yes');
check('screening delay with no EI -> CFC referral Yes', derived.cfcReferral, 'Yes');
check('no HS diploma -> grade', derived.parent1Grade, 'Did not complete high school / GED');
check('caregiver other than a parent -> lives with Other', derived.childLivesWith, 'other');
check('Medicaid benefit -> Medicaid insurance', derived.insurance, ['Medicaid']);
check('siblings from the same application', derived.siblings,
    [{ 'Name': 'Ava Parris', 'Date of birth': '2022-03-01' }, { 'Name': 'Leo Parris', 'Date of birth': '' }]);

// No application at all: nothing invented.
check('no application: nothing filled', Object.keys(S.interviewFormDataFromRecords(enr, { found: false }).formData), []);

console.log(fails ? fails + ' FAILED' : 'all passed');
process.exit(fails ? 1 : 0);
