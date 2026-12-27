/* ExceleRate Silver trainings — ONE definition, used by the Staff Portal's "Silver trainings"
   window and by the "What is left for Silver" checklist, so the two can never disagree.
   (Moved here from staff-portal.html, Dec 2026. Before that the checklist only knew about
   "How ERS Works", from a separate hand-ticked table.)

   The ExceleRate Illinois "Training Requirements for Licensed Child Care Centers" grid
   (INCCRRA, REV 07.01.26), Silver column. The centre requires the teaching-staff trainings
   of EVERY teacher, not just the 50% the grid asks for; the administrator trainings are added
   for the site program administrator.

   A training counts only when it is on the person's newest filed PDR (Sections 3-5, which is
   what makes it ExceleRate-approved), or when the grid says a Gateways credential meets it.

   Needs a credLevel(staff, 'ece'|'it'|'dir') function on the page (staff-portal.html and
   excelerate-silver.js each have one, with the same rule). */

// Which person is the site program administrator, by Registry number. A change of director is a one-line edit.
const SILVER_SITE_ADMIN_REGISTRY = ['N179660'];          // Megan Nooney

/* Trainings a Gateways credential satisfies, per the grid's footnote: ECE Credential
   Level 3-5, Infant Toddler Credential Level 3-5, or Illinois Director Credential I-III. */
const SILVER_CRED_MEETS = ['curriculumOverview', 'screening', 'assessment', 'weec', 'family',
    'transitions', 'cqi', 'clap', 'ipdp'];

const SILVER_TRAININGS = [
    /* Every teacher (and the administrator): every grid row whose attendees include
       "50% teaching staff", at Bronze OR Silver, since the centre asks it of all. */
    { key: 'ers', who: 'all', std: '1A', name: 'Environment Rating Scales',
      accepts: 'How ERS Works (2025), or An Introduction to the Environment Rating Scales (2007\u2013June 2025)',
      re: /how\s+ers\s+works|introduction\s+to\s+the\s+environment\s+rating\s+scales/i },
    { key: 'elg', who: 'all', std: '1B/1C', name: 'Early learning guidelines for your age group',
      accepts: 'Birth to three: Illinois Early Learning Guidelines (IELG). Preschool: Illinois Early Learning & Development Standards (IELDS).',
      re: /illinois\s+early\s+learning\s+guidelines|\bIELG\b|early\s+learning\s+(?:and|&)\s+development\s+standards|\bIELDS\b/i },
    { key: 'curriculumOverview', who: 'all', std: '1B', name: 'Curriculum overview',
      accepts: 'Finding a Curriculum that Works for You',
      re: /finding\s+a\s+curriculum/i },
    { key: 'curriculumSilver', who: 'all', std: '1B', name: 'Curriculum implementation',
      accepts: 'Creative Curriculum for Infants, Toddlers and Twos, or for Preschool (5th ed.) ($20); or Off the Shelf and into Practice: Using Your Curriculum Every Day',
      re: /creative\s+curriculum|off\s+the\s+shelf\s+and\s+into\s+practice/i },
    { key: 'weec', who: 'all', std: '1F', name: 'Inclusion of children with disabilities or delays',
      accepts: 'Welcoming Each & Every Child (WEEC), any length; or Special Care (2004\u20132012). An Associate or higher in ECE, child development or special education also meets it, confirmed by transcript.',
      re: /welcoming\s+each\s*(?:&|and)\s*every\s+child|\bWEEC\b|\bspecial\s+care\b/i },
    { key: 'clap', who: 'all', std: '3D', name: 'Linguistically & culturally appropriate practice',
      accepts: 'Basics of Culturally and Linguistically Appropriate Practice(s)',
      re: /culturally\s+and\s+linguistically\s+appropriate/i },
    // Site program administrator only
    { key: 'orientation', who: 'admin', std: '\u2014', name: 'ExceleRate Illinois Orientation',
      accepts: 'ExceleRate Illinois Orientation (for Child Care Centers)',
      re: /excelerate.{0,20}illinois.{0,30}orientation/i },
    { key: 'screening', who: 'admin', std: '1D', name: 'Child screening',
      accepts: 'Introduction to Developmental Screening Tools, or Early Childhood Developmental Screening (ECDS)',
      re: /introduction\s+to\s+developmental\s+screening|early\s+childhood\s+developmental\s+screening|\bECDS\b/i },
    { key: 'assessment', who: 'admin', std: '1E', name: 'Child assessment',
      accepts: 'Fundamentals of Child Assessment',
      re: /fundamentals\s+of\s+child\s+assessment/i },
    { key: 'family', who: 'admin', std: '2A', name: 'Family & community engagement',
      accepts: 'Family and Community: Partners in Learning',
      re: /family\s+and\s+community/i },
    { key: 'transitions', who: 'admin', std: '2B', name: 'Transitions',
      accepts: 'An Introduction to Transitions',
      re: /introduction\s+to\s+transitions/i },
    { key: 'pas', who: 'admin', std: '3A', name: 'Program administration',
      accepts: 'Getting Ready for the PAS (2nd Edition) ($15)',
      re: /getting\s+ready\s+for\s+the\s+pas/i },
    { key: 'cqi', who: 'admin', std: '3C', name: 'Continuous quality improvement',
      accepts: 'Understanding and Planning for Continuous Quality Improvement',
      re: /continuous\s+quality\s+improvement/i },
    { key: 'ipdp', who: 'admin', std: '4C', name: 'Staff development',
      accepts: 'Creating Individual Professional Development Plans',
      re: /individual\s+professional\s+development\s+plans?/i }
];

function isSilverSiteAdmin(s) {
    return !!(s && SILVER_SITE_ADMIN_REGISTRY.indexOf(String(s.RegistryId || '').toUpperCase()) >= 0);
}

// The credential that satisfies the credential-met trainings, in words, or ''.
function silverCredentialCover(s) {
    const ece = credLevel(s, 'ece'), it = credLevel(s, 'it'), dir = credLevel(s, 'dir');
    if (dir >= 1) return 'Illinois Director Credential Level ' + ['', 'I', 'II', 'III'][dir];
    if (ece >= 3) return 'ECE Credential Level ' + ece;
    if (it >= 3) return 'Infant Toddler Credential Level ' + it;
    return '';
}

// How one training stands for one person: the earliest PDR row that matches, and/or the
// credential that meets it. One function, so every card and every count agree.
function silverStatus(t, s, pdr) {
    const hit = pdr && pdr.trainings
        ? pdr.trainings.filter(x => t.re.test(x.title)).sort((a, b) => a.date.localeCompare(b.date))[0] || null
        : null;
    const cover = SILVER_CRED_MEETS.indexOf(t.key) >= 0 ? silverCredentialCover(s) : '';
    return { hit: hit, cover: cover, done: !!hit || !!cover };
}
