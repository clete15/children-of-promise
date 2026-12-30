const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
// Static responses are gzipped — see sendStatic(). Node built-in, no dependency added.
const zlib = require('zlib');
const { execSync } = require('child_process');
// Used for the document editor's JWT signing and its one-time file keys.
const crypto = require('crypto');

/* Writes a signed compliance form as a PDF. Hand-rolled rather than a dependency,
   because this project takes none; see pdf-form.js for what that costs and why the
   trade is worth it here. */
// jpegSize doubles as "is this really a readable JPEG?" when a signature arrives.
const { buildFormPdf, jpegSize } = require('./pdf-form.js');
// DOM-free half of the Parent Interview schema: used to print a portal-typed interview.
const piInterviewSchema = require('./pi-interview-schema.js');

/* Prevent crashes from unhandled errors.

   With one exception: a port conflict is not a crash to recover from, it means
   another copy of the server is already running and this one should not exist.
   Swallowing it left the wrapper restarting every 5 seconds forever while the
   original process carried on serving — which looked like a broken server and
   made a "restart" appear to succeed while changing nothing.

   Exiting with a non-zero code lets startup.bat stop instead of looping. */
process.on('uncaughtException', (err) => {
    if (err && err.code === 'EADDRINUSE') {
        console.error('');
        console.error('  ALREADY RUNNING: port ' + (err.port || '80/443') + ' is taken by another copy.');
        console.error('  Not restarting — the copy already running is still serving.');
        console.error('  To take over:  Stop-Process -Name node -Force   then  .\\startup.bat');
        console.error('');
        process.exit(1);
    }
    console.error('[CRASH PREVENTED]', err.message);
});
process.on('unhandledRejection', (err) => {
    console.error('[UNHANDLED REJECTION]', err);
});

const PORT = process.env.PORT || 80;
const HTTPS_PORT = 443;
const DB_SERVER = 'localhost\\SQLEXPRESS';
const DB_NAME = 'CofPMillstadt';
const EXTERNAL_DIR = path.join(__dirname, '..', 'External');

// SSL Certificate paths (from win-acme / Let's Encrypt)
const CERT_DIR = 'C:\\certs';
let sslOptions = null;
try {
    const certFiles = fs.readdirSync(CERT_DIR);
    const keyFile = certFiles.find(f => f.endsWith('-key.pem'));
    const chainFile = certFiles.find(f => f.endsWith('-chain.pem'));
    if (keyFile && chainFile) {
        sslOptions = {
            key: fs.readFileSync(path.join(CERT_DIR, keyFile)),
            cert: fs.readFileSync(path.join(CERT_DIR, chainFile)),
        };
        console.log('[SSL] Certificates loaded from', CERT_DIR);
    }
} catch (e) {
    console.log('[SSL] No certificates found, HTTPS disabled');
}

const MIME = {
    '.html': 'text/html', '.css': 'text/css',
    '.js': 'application/javascript', '.json': 'application/json',
    '.png': 'image/png', '.ico': 'image/x-icon',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.pdf': 'application/pdf',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.doc': 'application/msword'
};

/* Ask the browser to revalidate the internal pages and scripts.

   These were served with no cache headers at all, which leaves the browser free to guess,
   and browsers guess generously. The result is a portal running yesterday's JavaScript
   against today's server, which presents as "the page will not load" with nothing wrong on
   the server and nothing wrong in the code — the most expensive kind of fault to chase,
   and entirely avoidable.

   no-cache rather than no-store: the file is still cached, the browser just has to check it
   is current before reusing it. For a dozen staff on a local connection that check costs
   nothing, and it means a deploy reaches everyone without anybody being told to hard
   refresh.

   Images and stylesheets are deliberately left cacheable. They rarely change and they are
   not what breaks. */
function noStoreFor(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return (ext === '.html' || ext === '.js')
        ? { 'Cache-Control': 'no-cache, must-revalidate' }
        : {};
}

/* Text types worth compressing. Images, PDFs and Office files are already compressed
   containers — gzipping them burns CPU to add bytes. */
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt', '.xml']);
/* Below about a packet there is nothing to win and the gzip header can make it bigger. */
const COMPRESS_MIN_BYTES = 1024;

/* Send a static file: compressed when the browser accepts it, and with a validator so a
   repeat load can be answered 304 instead of resending the whole body.

   WHY THIS EXISTS — the pages here are big. isbe.html alone is ~360 KB, and one load of
   the PI roster pulls ~530 KB of HTML and scripts.

   noStoreFor() above asks the browser to revalidate .html and .js before reusing them,
   and that intent is right: a deploy has to reach everyone without anybody being told to
   hard refresh. But those responses carried NO ETag and NO Last-Modified. A browser told
   "check before you reuse" with nothing to check against cannot do anything except
   fetch the file again — so every single page load re-downloaded all ~530 KB, in full,
   uncompressed. The cache header was doing the opposite of its purpose.

   Two things fix it, and neither changes what anyone sees:
     - a validator, so the revalidation returns 304 with an empty body;
     - gzip, so a first load (or the load after a deploy) is roughly a fifth of the bytes.

   Deploy behaviour is deliberately UNCHANGED: must-revalidate still forces the check on
   every load, so new code is picked up as immediately as it was before. This only stops
   the check from costing a full re-download.

   The ETag is the file's size and mtime, not a hash of its contents. Hashing 360 KB on
   every request to avoid sending it is a bad trade, and mtime changes on deploy anyway
   because a git checkout rewrites the file. Weak (W/) because it is not byte-exact. */
function sendStatic(req, res, filePath, data, extraHeaders) {
    const ext = path.extname(filePath).toLowerCase();
    const headers = Object.assign(
        { 'Content-Type': MIME[ext] || 'text/plain' },
        extraHeaders || {});

    // Validator. Best-effort: if stat fails we simply send the body as before.
    let etag = null;
    try {
        const st = fs.statSync(filePath);
        etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    } catch (e) { /* no validator, no 304 — still correct, just not cheap */ }

    if (etag) {
        headers['ETag'] = etag;
        const seen = req.headers['if-none-match'];
        if (seen && seen.split(',').some(t => t.trim() === etag)) {
            /* 304 must not carry a body or a Content-Length for one. Keep the cache
               headers so the next load revalidates on the same terms. */
            res.writeHead(304, headers);
            return res.end();
        }
    }

    const accepts = String(req.headers['accept-encoding'] || '');
    if (COMPRESSIBLE.has(ext) && data.length >= COMPRESS_MIN_BYTES && /\bgzip\b/.test(accepts)) {
        let gz;
        try { gz = zlib.gzipSync(data, { level: 6 }); }
        catch (e) { gz = null; }   // fall through to uncompressed rather than fail the request
        if (gz && gz.length < data.length) {
            headers['Content-Encoding'] = 'gzip';
            // Tells any cache in front of us that the answer depends on the request header.
            headers['Vary'] = 'Accept-Encoding';
            headers['Content-Length'] = gz.length;
            res.writeHead(200, headers);
            return res.end(gz);
        }
    }

    // Lets the browser tell a finished response from a stalled one.
    headers['Content-Length'] = data.length;
    res.writeHead(200, headers);
    return res.end(data);
}

const COLS = ['Last_Name','First_Name','Birth_date','Start_Date','City_Town','Days_Old',
              'RoomNumber','Monday','Tuesday','Wednesday','Thursday','Friday',
              'Active','Category','PFA_PI_na','F_R_P_Food','IEP','Military'];

/* No TeacherDescription here on purpose. The room's teachers come from the Staff room
   links and nowhere else — see roomTeacherCaptions. The old column still exists in the
   table but nothing reads it; don't put it back. */
const ROOM_COLS = ['RoomNumber','Building','Room','Type','RequiredSlots','AgeRange','DCFSCapacity'];

/* The staff password must NEVER be written into this file.

   It was a plain constant here until Sep 2026, in a public GitHub repository —
   so it was readable by anyone who found the repo, and it guards children's
   records. Committing a secret to source control also means it stays in the
   history after removal, which is why the old value had to be retired rather
   than edited.

   Set it on the server once, in an Administrator PowerShell:

       setx COFP_STAFF_PASSWORD "the-new-password" /M

   then start a NEW console (setx only affects processes started afterwards).

   Refusing to start is deliberate. A default here would quietly become the
   real password on any machine that forgot to set the variable, which is the
   situation this replaced. */
const INTERNAL_PASSWORD = process.env.COFP_STAFF_PASSWORD;
if (!INTERNAL_PASSWORD) {
    console.error('');
    console.error('  REFUSING TO START: COFP_STAFF_PASSWORD is not set.');
    console.error('');
    console.error('  The staff password is no longer stored in the source code,');
    console.error('  because this repository was public and the old one was readable.');
    console.error('');
    console.error('  Set it once, in an Administrator PowerShell:');
    console.error('      setx COFP_STAFF_PASSWORD "your-new-password" /M');
    console.error('  then open a NEW console and start the server again.');
    console.error('');
    process.exit(1);
}

/* The password out of a Basic header, or ''.

   Pulled out so the shared-password check below and the per-staff actor
   resolution further down read the header the same way. Both used to be able to
   disagree about what counts as a credential, which is the sort of difference
   that only shows up as one endpoint letting someone in and another not. */
function basicPassword(req) {
    const auth = req.headers['authorization'];
    if (!auth || !auth.startsWith('Basic ')) return '';
    try {
        // The username half is ignored; only the password is checked.
        return Buffer.from(auth.slice(6), 'base64').toString().split(':')[1] || '';
    } catch (e) { return ''; }
}

function checkAuth(req, res) {
    /* Two ways to be authorised for the centre-level API:
         - the shared password (option A: the rescue fallback, so a deploy or a lost
           personal password can never lock the centre out), OR
         - a centre-admin personal token (Clete, Megan or Sara signed in as themselves
           at /me). Without this second path a centre admin who signed in personally —
           and so holds a token but NOT the shared password on that browser — would pass
           the dashboard's identity gate yet get 401 on every data call. Accepting their
           token here is what makes the personal sign-in actually work for the whole-
           centre view. A plain staff member's token is NOT accepted: their reach is
           their own record through the personal endpoints, not this centre-wide API. */
    const byCentreToken = staffIdIsAdmin(readSession(req.headers['x-staff-token']));
    if (basicPassword(req) !== INTERNAL_PASSWORD && !byCentreToken) {
        /* Deliberately NO 'WWW-Authenticate: Basic' header. That header is what makes
           the browser throw up its own native "Sign in to access this site" popup on
           top of our own password page — which is confusing and looks like a second,
           broken login. The 401 still rejects the request; the page's own sign-in
           form reads the 401 and shows its styled message. Security is unchanged;
           only the browser's built-in credential dialog is suppressed. */
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('Unauthorized');
        return false;
    }
    return true;
}

/* ── Classroom kiosk password ────────────────────────────────────────────────

   A SECOND shared password for the /classrooms tablet, where a teacher hands the
   device to a parent to sign on the stylus. It is deliberately weaker in reach than
   the admin password: it can read the child roster and the per-child tracking, open
   and save the child forms (permission slip, parent interview, screenings), and
   file signatures — and NOTHING else. It cannot reach staff records, appraisals,
   development plans, the admin dashboard, deploy, restart or SQL, because none of
   those endpoints call checkClassroomAuth — they still call checkAuth, which only
   accepts the admin password.

   So a tablet that lives in a classroom, and could be lost or handed around, carries
   a credential that reaches only child paperwork and signatures. If it walks off, no
   staff record or centre control goes with it.

   Defaults to 'cofpstaff' so the kiosk works in testing without setup; override in
   production with:  setx COFP_CLASSROOM_PASSWORD "something" /M  */
const CLASSROOM_PASSWORD = process.env.COFP_CLASSROOM_PASSWORD || 'cofpstaff';

// True when the caller holds EITHER the admin password OR the classroom password.
// Used only by the child-data + child-form endpoints the kiosk needs.
// Three ways in, because three legitimate callers reach child paperwork:
//   - the shared ADMIN password (director at a desk),
//   - the shared CLASSROOM password (the signing tablet, no personal login), and
//   - ANY signed-in staff member's personal token. This last one is what makes the
//     staff-portal model work: once a teacher signs in ONCE at the front door, the
//     ISBE roster and the child forms they were sent to do must open without a second
//     password. Child paperwork is squarely within a teacher's remit, so any valid
//     token is accepted here (unlike checkAuth, which is centre-admin only).
function hasClassroomAccess(req) {
    const pw = basicPassword(req);
    if (pw === INTERNAL_PASSWORD || pw === CLASSROOM_PASSWORD) return true;
    return !!readSession(req.headers['x-staff-token']);
}

/* Guard for the endpoints the classroom kiosk is allowed to reach. Same 401 shape
   as checkAuth (no WWW-Authenticate), so the kiosk page shows its own message. */
function checkClassroomAuth(req, res) {
    if (!hasClassroomAccess(req)) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('Unauthorized');
        return false;
    }
    return true;
}

/* Guard for the three dangerous IT controls — Deploy, Restart, run SQL. These ship
   code and change the server itself, so they are the IT tier, not the centre-admin
   tier: Clete only. Accepts the shared password (the API fallback, so a rescue
   deploy is always possible) OR a personal token belonging to an IT admin. A centre
   admin like Megan or Sara, signed in personally, is refused here — they run the
   centre, not the software. */
function checkITAdmin(req, res) {
    const bySharedPassword = basicPassword(req) === INTERNAL_PASSWORD;
    const byITToken = staffIdIsITAdmin(readSession(req.headers['x-staff-token']));
    if (!bySharedPassword && !byITToken) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('Unauthorized');
        return false;
    }
    return true;
}

/* ── Per-staff sign-in ──────────────────────────────────────────────────────

   The shared password says someone is allowed in. It cannot say who they are, so
   nothing built on it could ever serve one person their own file and not their
   colleague's. This adds identity alongside it rather than replacing it: the
   shared password continues to mean "the director", and a signed-in staff member
   is a second kind of caller with a much narrower reach.

   Passwords are never stored, only scrypt hashes with a per-row random salt, so
   two people picking the same password do not produce the same hash and a copy of
   the database does not hand over anyone's password. */

const PW_KEYLEN = 64;

function newSalt() {
    return crypto.randomBytes(16).toString('hex');
}

function hashPassword(password, salt) {
    return crypto.scryptSync(String(password), String(salt), PW_KEYLEN).toString('hex');
}

/* Constant-time comparison. A plain === leaks how much of a value matched through
   how long it took to answer, which over enough attempts narrows down a secret. */
function secretsMatch(a, b) {
    const ba = Buffer.from(String(a == null ? '' : a), 'utf8');
    const bb = Buffer.from(String(b == null ? '' : b), 'utf8');
    // timingSafeEqual throws on a length mismatch, and the length of a hash is
    // fixed anyway, so an unequal length is simply not a match.
    if (ba.length !== bb.length || ba.length === 0) return false;
    return crypto.timingSafeEqual(ba, bb);
}

/* The day-one credential: first name plus the initial of the last name.
   "Keyona Hentz" -> "KeyonaH". A single-word name has no initial to add, so it
   stands alone rather than producing a trailing letter that is not there. */
function enrolmentCode(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '';
    if (parts.length === 1) return parts[0];
    return parts[0] + parts[parts.length - 1][0].toUpperCase();
}

/* Sessions are signed rather than stored, so signing in costs no table and no
   cleanup job. The token carries the staff id and an expiry, and the signature is
   what makes it unforgeable — without it a staff member could simply edit the id
   in their own token and become someone else.

   COFP_SESSION_SECRET keeps sessions valid across a restart. Without it a key is
   generated at boot, which is safe but means every deploy signs staff out. */
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;   // a working day, then sign in again
const SESSION_SECRET = process.env.COFP_SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.COFP_SESSION_SECRET) {
    console.log('[STAFF AUTH] COFP_SESSION_SECRET is not set, so staff sessions are signed with');
    console.log('             a key made at startup and every restart signs staff out. To keep');
    console.log('             them signed in across deploys, set it once:');
    console.log('               setx COFP_SESSION_SECRET "<a long random string>" /M');
}

function signSession(staffId) {
    const body = String(staffId) + '.' + (Date.now() + SESSION_TTL_MS);
    return body + '.' + crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('hex');
}

// The staff id a token vouches for, or null if it is forged, malformed or expired.
function readSession(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const body = parts[0] + '.' + parts[1];
    const expect = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('hex');
    if (!secretsMatch(parts[2], expect)) return null;
    if (!/^\d+$/.test(parts[1]) || Date.now() > parseInt(parts[1], 10)) return null;
    const id = parseInt(parts[0], 10);
    return id > 0 ? id : null;
}

/* ── Who may look at everybody ──────────────────────────────────────────────

   Until now "may see the whole roster" meant "holds the shared password". That made the
   reach a property of a password rather than of a person, with two consequences: anybody
   who learned the shared password inherited it, and Clete signing in as HIMSELF lost it —
   he became just another staff member and could only see his own record.

   So administration is attached to the person. Signing in personally now carries the same
   reach as the shared password for these two, and nothing changes for anyone else.

   Deliberately an explicit list of login names rather than a rule over Role. "Director"
   would also match Pamela, who directs the before-and-after-school programme and has no
   business in a colleague's appraisal, and a rule that quietly widens as job titles change
   is the wrong shape for a permission. Two names, changed here, visible in one place.

   Compared case-insensitively against LoginName, which is derived as FirstnameL.

   TWO tiers, deliberately separate:

   CENTRE ADMIN (STAFF_ADMIN_LOGINS) — the whole-centre view: the full roster, staff
   records, compliance, the staff chooser. Clete, Megan and Sara. This is what the
   admin dashboard and the `admin` flag gate.

   IT ADMIN (IT_ADMIN_LOGINS) — the dangerous controls: Deploy, Restart and raw SQL,
   i.e. the ability to ship code and change the server. Clete only, because these
   change the software, not the centre's records. A director could be added here the
   day they are trained to ship updates through Kiro. Every IT admin is also a centre
   admin, but not the other way round. */
const STAFF_ADMIN_LOGINS = ['CleteH', 'MeganN', 'SaraH'];
const IT_ADMIN_LOGINS = ['CleteH'];

/* OPERATIONS tier — a third, narrower tier between teacher and centre admin. An ops
   staff member sees the Daily Operations cards (Enrollment Management, ISBE PFA/PI,
   Child Files) but NOT the centre-wide Administration / Compliance sections and NOT
   the IT controls. These are lead/float teachers trusted to work the roster and the
   compliance checklists day to day. Every centre admin is implicitly ops too.
   LoginName is the stored login (first name + last initial by convention). */
const OPS_LOGINS = ['KeyonaH', 'PaigeH', 'TaraG'];

function isAdminLogin(loginName) {
    const l = String(loginName || '').trim().toLowerCase();
    if (!l) return false;
    return STAFF_ADMIN_LOGINS.some(a => a.toLowerCase() === l);
}

function isITAdminLogin(loginName) {
    const l = String(loginName || '').trim().toLowerCase();
    if (!l) return false;
    return IT_ADMIN_LOGINS.some(a => a.toLowerCase() === l);
}

/* Ops if explicitly listed, or if already a centre admin (admins see everything,
   so they are a superset of ops). */
function isOpsLogin(loginName) {
    const l = String(loginName || '').trim().toLowerCase();
    if (!l) return false;
    if (isAdminLogin(l)) return true;
    return OPS_LOGINS.some(a => a.toLowerCase() === l);
}

/* Is this staff id one of the administrators? Read from the row rather than passed in,
   because the caller usually has only an id out of a session token. */
function staffIdIsAdmin(staffId) {
    const id = parseInt(staffId, 10);
    if (!id) return false;
    const r = runSQLRows(`SELECT ISNULL(LoginName,'') AS LoginName FROM Staff WHERE Id=${id}`);
    if (!r.ok || !r.rows[0]) return false;
    return isAdminLogin(r.rows[0].LoginName);
}

// As above, but for the IT tier (deploy/restart/sql).
function staffIdIsITAdmin(staffId) {
    const id = parseInt(staffId, 10);
    if (!id) return false;
    const r = runSQLRows(`SELECT ISNULL(LoginName,'') AS LoginName FROM Staff WHERE Id=${id}`);
    if (!r.ok || !r.rows[0]) return false;
    return isITAdminLogin(r.rows[0].LoginName);
}

// As above, but for the Operations tier (Daily Operations cards).
function staffIdIsOps(staffId) {
    const id = parseInt(staffId, 10);
    if (!id) return false;
    const r = runSQLRows(`SELECT ISNULL(LoginName,'') AS LoginName FROM Staff WHERE Id=${id}`);
    if (!r.ok || !r.rows[0]) return false;
    return isOpsLogin(r.rows[0].LoginName);
}

/* Who is asking? Either the director by shared password, or one specific staff
   member by signed token, or nobody.

   Deliberately never reads a staff id from the query string or the body. That is
   the whole point: an id the caller supplies is a request, not an identity, and
   treating it as one is how "my page" becomes "anyone's page". */
function resolveActor(req) {
    if (basicPassword(req) === INTERNAL_PASSWORD) {
        /* The shared password is the API fallback (option A): it still authorises the
           centre-level API so a deploy can never lock everyone out. itAdmin is true
           here too, so the IT controls keep working from the shared password if a
           personal sign-in is ever unavailable. What it does NOT do is render the
           admin VIEW — the dashboard page requires a centre-admin personal token, so a
           staff member who merely knows the shared password cannot see the roster. */
        return { director: true, staffId: null, admin: true, itAdmin: true };
    }
    const id = readSession(req.headers['x-staff-token']);
    /* `admin` is what widens the reach; `director` still means "arrived by shared
       password" and is left alone, because several endpoints use it to mean exactly that.
       Anything that should apply to Clete/Megan/Sara signed in as themselves checks admin;
       the three dangerous controls check itAdmin (Clete only). */
    if (id) return { director: false, staffId: id, admin: staffIdIsAdmin(id), itAdmin: staffIdIsITAdmin(id) };
    return null;
}

/* Guard for the endpoints that either kind of caller may reach. Answers 401 and
   returns null when nobody is signed in, so callers can `if (!actor) return;`. */
function requireActor(req, res) {
    const actor = resolveActor(req);
    if (!actor) {
        sendJSON(res, 401, { error: 'Sign in first' });
        return null;
    }
    return actor;
}

/* May this caller see or change this staff member's record?
   The director may reach anyone; a staff member only themselves. */
function actorMayTouch(actor, staffId) {
    if (!actor) return false;
    if (actor.director || actor.admin) return true;
    return String(actor.staffId) === String(staffId);
}

/* ── Whose is it? ──────────────────────────────────────────────────────────

   The per-person PAS forms and the development plans were built for a single
   caller who could see everything, so ownership was never something the server
   had to answer. It does now, and these three are the answer.

   No new columns were needed. The per-person worksheets already record who they
   belong to in their scope key, and a plan already carries a StaffId — the
   information was there, it simply had nobody asking. */

/* The staff member a PAS worksheet scope belongs to, or null when it belongs to
   the programme rather than a person.

   pas-store.js builds these from the "__" separator, so
   "pas_annual_appraisal__staff7_2026-2027" is stored as worksheet
   "pas_annual_appraisal" with scope "staff7_2026-2027". A classroom scope
   ("Infant") or an empty one names no person and stays with the director. */
function pasScopeStaffId(scopeKey) {
    const m = /^staff(\d+)(?:_|$)/.exec(String(scopeKey || '').trim());
    return m ? parseInt(m[1], 10) : null;
}

// The staff member a development plan is for, or null if there is no such plan.
function devPlanStaffId(planId) {
    const id = parseInt(planId, 10);
    if (!id) return { ok: true, staffId: null };
    const r = runSQLRows(`SELECT StaffId FROM StaffDevelopmentPlan WHERE Id=${id}`,
        staffDevPlanEnsureSQL() + 'GO\n');
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, staffId: r.rows[0] ? parseInt(r.rows[0].StaffId, 10) : null };
}

/* The staff member a goal belongs to, reached through its plan. A goal names only
   its plan, so ownership has to be followed one step rather than read directly. */
function devGoalStaffId(goalId) {
    const id = parseInt(goalId, 10);
    if (!id) return { ok: true, staffId: null };
    const r = runSQLRows(
        `SELECT p.StaffId AS StaffId FROM StaffDevelopmentGoal g
         JOIN StaffDevelopmentPlan p ON p.Id = g.PlanId WHERE g.Id=${id}`,
        staffDevPlanEnsureSQL() + 'GO\n');
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, staffId: r.rows[0] ? parseInt(r.rows[0].StaffId, 10) : null };
}

/* Gives every staff member an account if they do not have one yet.

   Run on demand rather than at boot, the way the rest of the schema work here is,
   so a fresh database or a newly hired member of staff heals itself on the next
   sign-in instead of needing a migration to be remembered.

   The first password is the login name, so there is one thing to tell someone
   rather than two: "you are MollyE and your password is MollyE, change it when you
   get in". MustChangePassword is set with it, so that arrangement cannot outlive
   the first sign-in.

   The placeholder row is skipped. "New Teacher" is a slot on the staff list, not a
   person, and handing it an account would leave a working login named after a
   vacancy. */
function ensureStaffCredentials() {
    const r = runSQLRows(
        `SELECT Id, Name, ISNULL(LoginName,'') AS LoginName,
                CASE WHEN ISNULL(PasswordHash,'') = '' THEN 0 ELSE 1 END AS HasPassword
         FROM Staff`,
        staffEnsureSQL() + 'GO\n');
    if (!r.ok) return { ok: false, error: r.error };

    const taken = new Set(r.rows
        .map(x => String(x.LoginName || '').trim().toLowerCase())
        .filter(Boolean));
    const updates = [];

    r.rows.forEach(row => {
        if (row.HasPassword && String(row.LoginName || '').trim()) return;
        const name = String(row.Name || '').trim();
        if (!name || /^new teacher$/i.test(name)) return;

        let login = String(row.LoginName || '').trim() || enrolmentCode(name);
        if (!login) return;
        /* Two people can derive the same code — any second Sara with an H surname
           would — and a duplicate login is one person unable to sign in at all. A
           number is appended rather than more of the surname, because the second
           letter collides just as easily and the result stops being predictable
           either way. The director can rename it afterwards. */
        if (taken.has(login.toLowerCase()) && !String(row.LoginName || '').trim()) {
            let n = 2;
            while (taken.has((login + n).toLowerCase())) n++;
            login = login + n;
        }
        taken.add(login.toLowerCase());

        const salt = newSalt();
        updates.push({ id: row.Id, login: login, salt: salt, hash: hashPassword(login, salt) });
    });

    if (!updates.length) return { ok: true, seeded: 0 };
    const sql = updates.map(u =>
        `UPDATE Staff SET LoginName=${esc(u.login)}, PasswordHash=${esc(u.hash)},`
        + ` PasswordSalt=${esc(u.salt)}, MustChangePassword=1 WHERE Id=${parseInt(u.id, 10)};`
    ).join('\n');
    const w = runSQL(sql);
    if (!w.ok) return { ok: false, error: w.error };
    console.log('[STAFF AUTH] enrolled ' + updates.length + ' staff account(s): '
        + updates.map(u => u.login).join(', '));
    return { ok: true, seeded: updates.length };
}

/* Reads one staff member's credential row by login name.
   Returns { ok, row } where row is null for an unknown name. */
function staffCredentialRow(loginName) {
    const r = runSQLRows(
        `SELECT Id, Name, ISNULL(LoginName,'') AS LoginName,
                ISNULL(PasswordHash,'') AS PasswordHash,
                ISNULL(PasswordSalt,'') AS PasswordSalt,
                ISNULL(CAST(MustChangePassword AS INT), 1) AS MustChangePassword,
                ISNULL(CAST(Active AS INT), 1) AS Active
         FROM Staff WHERE LOWER(LoginName) = ${esc(String(loginName || '').trim().toLowerCase())}`);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, row: r.rows[0] || null };
}

function esc(v) {
    if (v === null || v === undefined || v === '') return 'NULL';
    return `'${String(v).replace(/'/g, "''")}'`;
}

function bit(v) {
    if (v === true || v === 'Yes' || v === '1' || v === 1) return 1;
    if (v === false || v === 'No' || v === '0' || v === 0) return 0;
    return 'NULL';
}

/* ── Free/Reduced/Paid + CCAP eligibility — ONE source of truth ──────────────
   The persisted F_R_P_Food value is set here on the server, so the server is the
   authority. This used to be computed in three inconsistent server places (POST and
   PUT hardcoded to the 2026 table, the bulk recalc date-based, the CCAP report fixed
   to 2025) — which meant an individual save and a bulk recalc could disagree, and the
   saved value used next year's thresholds before July 1. Consolidated here and made
   date-based so every path agrees and rolls over on July 1 like the client (app.js).

   The numbers MUST match Internal/app.js USDA_GUIDELINES / CCAP_GUIDELINES — the client
   only draws a live preview; if the two drift the preview lies about what gets saved.
   Each array is 8 entries indexed by household size 1..8 (8 = "8 or more"); add the
   next year's official published figures here (and in app.js) each spring. */
const USDA_GUIDELINES = {
    2025: { free: [20163,27339,34515,41691,48867,56043,63219,70395], reduced: [28694,38907,49120,59333,69546,79759,89972,100185] },
    2026: { free: [20748,28132,35516,42900,50284,57668,65052,72436], reduced: [29526,40034,50542,61050,71558,82066,92574,103082] },
};
const CCAP_GUIDELINES = {
    2025: [35213,47588,59963,72338,84713,97088,109463,121838],
    2026: [35910,48690,61470,74250,87030,99810,112590,125370],
};

// Which guideline year is in force: effective July 1 (month index 6) each year.
function frpYear(now) {
    const d = now || new Date();
    return d.getMonth() >= 6 ? d.getFullYear() : d.getFullYear() - 1;
}
function usdaTables() {
    const y = frpYear();
    const g = USDA_GUIDELINES[y] || USDA_GUIDELINES[Object.keys(USDA_GUIDELINES).pop()];
    return { year: y, free: g.free, reduced: g.reduced };
}
function ccapTable() {
    const y = frpYear();
    return CCAP_GUIDELINES[y] || CCAP_GUIDELINES[Object.keys(CCAP_GUIDELINES).pop()];
}

/* The single F/R/P rule. Free is categorical (any public benefit, foster, military,
   PFA) or income at/below the free line; Reduced is at/below the reduced line; else
   Paid. Blank income is treated as 100000 (→ Paid) exactly as the client does. */
function computeFrp({ income, householdSize, benefits, isFoster, isMilitary, isPFA }) {
    const t = usdaTables();
    const idx = Math.max(1, Math.min(parseInt(householdSize, 10) || 1, 8)) - 1;
    const inc = parseInt(income, 10) || 100000;
    if (benefits || isFoster || isMilitary || isPFA || inc <= t.free[idx]) return 'Free';
    if (inc <= t.reduced[idx]) return 'Reduced';
    return 'Paid';
}

// The F_R_P_Food column as a SQL CASE, from the in-force tables. Used by the bulk
// recalculate so it applies the exact same rule and year as an individual save.
function frpSqlCase() {
    const t = usdaTables();
    const bySize = arr => 'CASE ISNULL(HouseholdSize,1) '
        + arr.map((v, i) => i < 7 ? `WHEN ${i + 1} THEN ${v}` : `ELSE ${v}`).join(' ') + ' END';
    return `CASE
        WHEN ISNULL(PublicBenefits,'') <> '' THEN 'Free'
        WHEN Category = 'Foster' THEN 'Free'
        WHEN Military = 'Yes' OR Military = 'YES' THEN 'Free'
        WHEN PFA_PI_na = 'PFA' THEN 'Free'
        WHEN ISNULL(HouseholdIncome,100000) <= ${bySize(t.free)} THEN 'Free'
        WHEN ISNULL(HouseholdIncome,100000) <= ${bySize(t.reduced)} THEN 'Reduced'
        ELSE 'Paid' END`;
}

// The CCAP-eligible income test as a SQL boolean expression, from the in-force CCAP
// table — so the Reports "families who may qualify for CCAP" list rolls over too.
function ccapSqlPredicate(incomeCol, sizeCol) {
    const c = ccapTable();
    return '(' + c.map((v, i) =>
        i < 7 ? `(${sizeCol}=${i + 1} AND ${incomeCol}<=${v})`
              : `(${sizeCol}>=8 AND ${incomeCol}<=${v})`).join(' OR ') + ')';
}

// ── sqlcmd transport encoding ──
// runSQL() shells out to sqlcmd with `-s "|" -W -h -1`, so results come back as
// one line per row with columns separated by '|'. That means any stored value
// containing a literal '|' shifts every later column, and any value containing a
// line break splits one row into several unparseable lines.
//
// Free-text form fields (textareas) hit both cases routinely. Rather than
// mangling what we store, we keep the real text in the database and encode only
// the transport: wrap text columns in txCol() on the way out and run the value
// through txDecode() after splitting. Sentinels are plain ASCII so they survive
// whatever code page sqlcmd writes -- a non-ASCII sentinel such as CHAR(166)
// would come back as a replacement char once execSync decoded the output utf8.
const TX_PIPE = '{PIPE}';
const TX_NL = '{NL}';

function txCol(col, alias) {
    return `REPLACE(REPLACE(REPLACE(ISNULL(${col},''),'|','${TX_PIPE}'),CHAR(13),''),CHAR(10),'${TX_NL}') AS ${alias || col}`;
}

function txDecode(v) {
    return String(v == null ? '' : v).split(TX_NL).join('\n').split(TX_PIPE).join('|');
}

// ── School year ──
// Every per-child record is scoped to a school year. Without this, a returning
// child carried last year's ticked checkboxes into the new year and saving a new
// permission slip or screening overwrote the previous year's record, which the
// PICC needs kept (permission is valid July 1 to June 30, and the Individual
// Family Goal Plan must show annual updates).
//
// The year rolls over on July 1, matching getSchoolYear() in the browser and the
// The Monday of the week a date falls in, as an ISO 'YYYY-MM-DD' string. Used as the
// WeekStart key for the staff schedule so every day of a week resolves to one row-set.
// Built from local date parts (not toISOString, which would shift across midnight UTC).
function mondayOf(dateLike) {
    const d = new Date(dateLike);
    const dow = (d.getDay() + 6) % 7;         // 0=Mon .. 6=Sun
    d.setDate(d.getDate() - dow);
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + day;
}

// USDA threshold boundary already used for F/R/P.
function currentSchoolYear() {
    const now = new Date();
    const start = now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
    return start + '-' + (start + 1);
}

// Rows created before the SchoolYear columns existed are stamped with this on
// migration. All of that data was entered during the 2025-2026 year.
const LEGACY_SCHOOL_YEAR = '2025-2026';

// Accepts a year from the client but never trusts it into SQL unescaped, and
// falls back to the current year so an older client that omits it still works.
function resolveSchoolYear(v) {
    const s = String(v || '').trim();
    return /^\d{4}-\d{4}$/.test(s) ? s : currentSchoolYear();
}

// Adds SchoolYear to a table that predates it, backfills existing rows, and
// returns the DDL. Safe to re-run.
//
// Ends with GO, and every caller depends on that. SQL Server compiles an entire
// batch before executing any of it, and deferred name resolution covers a missing
// TABLE but not a missing COLUMN on a table that already exists. So "ALTER TABLE
// ADD SchoolYear" followed in the SAME batch by "SELECT ... WHERE SchoolYear=..."
// fails to compile - and because compilation fails, the ALTER never runs either.
// That is a permanent deadlock, not a transient error: the migration can never
// apply, and every request logs "Invalid column name 'SchoolYear'" forever. It is
// exactly what happened to ISBETracking's 11 newer columns. This function is the
// last DDL in every caller, so terminating the batch here fixes all of them.
function schoolYearColumnSQL(table) {
    // Guarded on the table existing as well as the column, because callers run
    // this before a SELECT that may be the first thing to touch the table.
    return `IF EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='${table}')
   AND NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='${table}' AND COLUMN_NAME='SchoolYear')
BEGIN
    EXEC('ALTER TABLE ${table} ADD SchoolYear NVARCHAR(20)');
    EXEC('UPDATE ${table} SET SchoolYear=''${LEGACY_SCHOOL_YEAR}'' WHERE SchoolYear IS NULL');
END;
GO
`;
}

// ── ISBETracking schema ──
// Single source of truth for the checklist columns. Every read and write runs the
// ensure block first, so a fresh database (or one predating a column we added
// later) heals itself instead of failing. EnterSIS and RemoveFromSIS were
// accepted by the PUT whitelist but never existed as columns, so those two
// checkboxes silently failed to save until this list took over.
const ISBE_TRACKING_COLUMNS = [
    'PermissionSlip', 'ParentInterview', 'ProofOfIncome', 'EnterSIS',
    /* Three report cards: Fall, Winter, Spring. FallReport is the new one; the two
       older names are kept because they hold live ticks and uploaded files —
       MidYearReport IS the winter card and EndYearReport IS the spring card. The
       term-to-field mapping and the due dates live in ONE place, REPORT_CARDS in
       Internal/child-forms.js. Do not rename these columns. */
    'BegASQ', 'BegASE', 'FallReport', 'MidYearReport', 'EndASQ', 'EndASE', 'EndYearReport',
    // Weighted Eligibility applies to BOTH programs (PFA priority/weighted enrollment
    // and PI), so it has no program restriction on the roster.
    'WeightedEligibility',
    // PFA end-of-year Exit Interview (PFA Item 4). A per-child signed form confirming
    // the ASQ/ASE screening results and the final Teaching Strategies Gold report card
    // were shared with the parent. Signable from the staff classroom card OR the parent
    // portal; a filed signed PDF turns the child's pill green.
    'ExitInterview',
    // PICC per-child document forms (Prevention Initiative only).
    'ScreeningResultsShared',
    'FamilyCenteredAssessment', 'FamilyGoalPlan', 'TransitionPlan', 'Referral',
    // RemoveFromSIS is retained server-side but no longer shown on the roster (dropped
    // on request as end-of-year housekeeping); it stays whitelisted for the tracking PUT.
    'RemoveFromSIS', 'GrantPerfReport'
];

/* The required documents in each child's file (compliance Item 2). Each is either
   marked "on file" (a paper copy in the child's folder) or has a scan attached — both
   go through the same child folder as every other child artefact. Keyed by a stable
   docKey; the value is the human label used for the filed scan's filename and the grid
   column header. "if applicable" documents (behavior/transition plan) are optional. */
const CHILD_DOC_KEYS = {
    birthcert: 'Birth Certificate',
    immunizations: 'Physical & Immunization Records',
    vision: 'Vision Screening',
    hearing: 'Hearing Screening',
    emergency: 'Emergency Contacts / Release',
    incomeproof: 'Proof of Income',
    behaviorplan: 'Behavior Support Plan',
    transitionplan: 'Transition Plan'
};

function isbeTrackingEnsureSQL() {
    let sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ISBETracking')
    CREATE TABLE ISBETracking (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StudentId INT NOT NULL,
        SchoolYear NVARCHAR(20)
    );
`;
    for (const c of ISBE_TRACKING_COLUMNS) {
        sql += `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='ISBETracking' AND COLUMN_NAME='${c}') ALTER TABLE ISBETracking ADD ${c} BIT DEFAULT 0;\n`;
    }
    // schoolYearColumnSQL ends the batch, which is what lets the ALTERs above be
    // visible to the caller's SELECT. Without that the healing code deadlocked.
    sql += schoolYearColumnSQL('ISBETracking');
    return sql;
}

// Ticks one checklist column for a student in a given year. Used by every form
// save so the roster reflects a completed form immediately. Kept in one place
// because there are six form handlers that all need identical upsert semantics.
function trackingTickSQL(studentId, year, field) {
    return `IF EXISTS (SELECT 1 FROM ISBETracking WHERE StudentId=${studentId} AND SchoolYear=${esc(year)})
    UPDATE ISBETracking SET ${field}=1 WHERE StudentId=${studentId} AND SchoolYear=${esc(year)}
ELSE
    INSERT INTO ISBETracking (StudentId,SchoolYear,${field}) VALUES (${studentId},${esc(year)},1);
`;
}

// ── PICC per-child document forms ──
// PI6.A Family Centered Assessment, PI6.B Individual Family Goal Plan,
// PI7.A Transition Plan and PI7.B Referral all need the same treatment: one row
// per student, a printable form, and an auto-checked box on the roster. Rather
// than four near-identical endpoint pairs, each form is declared here as
// [columnName, sqlType, jsonKey] and served by one generic GET/POST.
// Column order drives both the INSERT and the SELECT, so it must stay stable;
// append new fields at the end and the migration below adds them in place.
const PI_DOC_FORMS = {
    'family-assessment': {
        table: 'PIFamilyAssessments',
        trackingColumn: 'FamilyCenteredAssessment',
        columns: [
            ['AssessmentDate', 'NVARCHAR(20)', 'assessmentDate'],
            ['EnrollmentDate', 'NVARCHAR(20)', 'enrollmentDate'],
            ['AssessmentTool', 'NVARCHAR(200)', 'assessmentTool'],
            ['ToolOther', 'NVARCHAR(300)', 'toolOther'],
            ['CompletedBy', 'NVARCHAR(200)', 'completedBy'],
            ['FamilyStrengths', 'NVARCHAR(MAX)', 'familyStrengths'],
            ['FamilyNeeds', 'NVARCHAR(MAX)', 'familyNeeds'],
            ['AreasOfConcern', 'NVARCHAR(MAX)', 'areasOfConcern'],
            ['NextSteps', 'NVARCHAR(MAX)', 'nextSteps'],
            ['ParentSignature', 'NVARCHAR(200)', 'parentSignature'],
            ['StaffSignature', 'NVARCHAR(200)', 'staffSignature'],
            ['SignedDate', 'NVARCHAR(20)', 'signedDate']
        ]
    },
    'family-goal-plan': {
        table: 'PIFamilyGoalPlans',
        trackingColumn: 'FamilyGoalPlan',
        columns: [
            ['PlanDate', 'NVARCHAR(20)', 'planDate'],
            ['EnrollmentDate', 'NVARCHAR(20)', 'enrollmentDate'],
            ['PlanType', 'NVARCHAR(60)', 'planType'],
            ['FamilyStrengths', 'NVARCHAR(MAX)', 'familyStrengths'],
            ['Goal1', 'NVARCHAR(MAX)', 'goal1'],
            ['Goal1Steps', 'NVARCHAR(MAX)', 'goal1Steps'],
            ['Goal1Resources', 'NVARCHAR(MAX)', 'goal1Resources'],
            ['Goal1Responsible', 'NVARCHAR(200)', 'goal1Responsible'],
            ['Goal1Target', 'NVARCHAR(20)', 'goal1Target'],
            ['Goal1Status', 'NVARCHAR(40)', 'goal1Status'],
            ['Goal2', 'NVARCHAR(MAX)', 'goal2'],
            ['Goal2Steps', 'NVARCHAR(MAX)', 'goal2Steps'],
            ['Goal2Resources', 'NVARCHAR(MAX)', 'goal2Resources'],
            ['Goal2Responsible', 'NVARCHAR(200)', 'goal2Responsible'],
            ['Goal2Target', 'NVARCHAR(20)', 'goal2Target'],
            ['Goal2Status', 'NVARCHAR(40)', 'goal2Status'],
            ['Goal3', 'NVARCHAR(MAX)', 'goal3'],
            ['Goal3Steps', 'NVARCHAR(MAX)', 'goal3Steps'],
            ['Goal3Resources', 'NVARCHAR(MAX)', 'goal3Resources'],
            ['Goal3Responsible', 'NVARCHAR(200)', 'goal3Responsible'],
            ['Goal3Target', 'NVARCHAR(20)', 'goal3Target'],
            ['Goal3Status', 'NVARCHAR(40)', 'goal3Status'],
            ['NextReviewDate', 'NVARCHAR(20)', 'nextReviewDate'],
            ['ParentSignature', 'NVARCHAR(200)', 'parentSignature'],
            ['StaffSignature', 'NVARCHAR(200)', 'staffSignature'],
            ['SignedDate', 'NVARCHAR(20)', 'signedDate']
        ]
    },
    'transition-plan': {
        table: 'PITransitionPlans',
        trackingColumn: 'TransitionPlan',
        columns: [
            ['PlanDate', 'NVARCHAR(20)', 'planDate'],
            ['TransitionType', 'NVARCHAR(120)', 'transitionType'],
            ['TransitionDate', 'NVARCHAR(20)', 'transitionDate'],
            ['ReceivingProgram', 'NVARCHAR(300)', 'receivingProgram'],
            ['ReceivingContact', 'NVARCHAR(200)', 'receivingContact'],
            ['ReceivingPhone', 'NVARCHAR(60)', 'receivingPhone'],
            ['CurrentServices', 'NVARCHAR(MAX)', 'currentServices'],
            ['TransitionSteps', 'NVARCHAR(MAX)', 'transitionSteps'],
            ['RecordsTransferred', 'NVARCHAR(MAX)', 'recordsTransferred'],
            ['ParentNotifiedDate', 'NVARCHAR(20)', 'parentNotifiedDate'],
            ['RecordsConsent', 'NVARCHAR(20)', 'recordsConsent'],
            ['FamilyConcerns', 'NVARCHAR(MAX)', 'familyConcerns'],
            ['StaffResponsible', 'NVARCHAR(200)', 'staffResponsible'],
            ['SuddenExit', 'NVARCHAR(20)', 'suddenExit'],
            ['ContactAttempts', 'NVARCHAR(MAX)', 'contactAttempts'],
            ['ParentSignature', 'NVARCHAR(200)', 'parentSignature'],
            ['StaffSignature', 'NVARCHAR(200)', 'staffSignature'],
            ['SignedDate', 'NVARCHAR(20)', 'signedDate']
        ]
    },
    'screening-results-shared': {
        table: 'PIScreeningResultsShared',
        trackingColumn: 'ScreeningResultsShared',
        columns: [
            ['ToolUsed', 'NVARCHAR(120)', 'toolUsed'],
            ['ToolOther', 'NVARCHAR(200)', 'toolOther'],
            ['ScreeningDate', 'NVARCHAR(20)', 'screeningDate'],
            ['ScreenerName', 'NVARCHAR(200)', 'screenerName'],
            ['ResultsSummary', 'NVARCHAR(MAX)', 'resultsSummary'],
            ['SharedDate', 'NVARCHAR(20)', 'sharedDate'],
            ['SharedWith', 'NVARCHAR(200)', 'sharedWith'],
            ['SharedMethod', 'NVARCHAR(120)', 'sharedMethod'],
            ['EvidenceOfSharing', 'NVARCHAR(MAX)', 'evidenceOfSharing'],
            ['ParentResponse', 'NVARCHAR(MAX)', 'parentResponse'],
            ['ConcernIdentified', 'NVARCHAR(10)', 'concernIdentified'],
            ['ReferralMade', 'NVARCHAR(20)', 'referralMade'],
            ['FollowUpNotes', 'NVARCHAR(MAX)', 'followUpNotes'],
            ['ParentSignature', 'NVARCHAR(200)', 'parentSignature'],
            ['StaffSignature', 'NVARCHAR(200)', 'staffSignature'],
            ['SignedDate', 'NVARCHAR(20)', 'signedDate']
        ]
    },
    'referral': {
        table: 'PIReferrals',
        trackingColumn: 'Referral',
        columns: [
            ['NotApplicable', 'NVARCHAR(20)', 'notApplicable'],
            ['NotApplicableReason', 'NVARCHAR(MAX)', 'notApplicableReason'],
            ['ReferralDate', 'NVARCHAR(20)', 'referralDate'],
            ['ReferralReason', 'NVARCHAR(200)', 'referralReason'],
            ['ConcernSource', 'NVARCHAR(200)', 'concernSource'],
            ['ConcernDetail', 'NVARCHAR(MAX)', 'concernDetail'],
            ['ReferredTo', 'NVARCHAR(300)', 'referredTo'],
            ['AgencyContact', 'NVARCHAR(200)', 'agencyContact'],
            ['AgencyPhone', 'NVARCHAR(60)', 'agencyPhone'],
            ['ReferredBy', 'NVARCHAR(200)', 'referredBy'],
            ['ParentNotifiedDate', 'NVARCHAR(20)', 'parentNotifiedDate'],
            ['ParentConsent', 'NVARCHAR(20)', 'parentConsent'],
            ['Outcome', 'NVARCHAR(120)', 'outcome'],
            ['OutcomeDate', 'NVARCHAR(20)', 'outcomeDate'],
            ['FollowUpNotes', 'NVARCHAR(MAX)', 'followUpNotes'],
            ['StaffSignature', 'NVARCHAR(200)', 'staffSignature'],
            ['SignedDate', 'NVARCHAR(20)', 'signedDate']
        ]
    }
};

// ── ParentInterviews schema ──
// PICC PI5.L requires the preferred language to be identified on the Parent
// Interview Form, and PI5.M requires a section recording translator
// arrangements. The checklist states neither section may be left blank. The
// table predates these columns in production, hence the migrations.
const PARENT_INTERVIEW_ADDED_COLUMNS = [
    ['PreferredLanguage', 'NVARCHAR(120)'],
    ['TranslatorNeeded', 'NVARCHAR(20)'],
    ['TranslatorArrangements', 'NVARCHAR(MAX)'],
    ['FormData', 'NVARCHAR(MAX)']
];

/* ── Parent Interview answers collected on the pre-enrollment form (Dec 2026) ──
   Not scored: they never touch Score, the weighted criteria or the waiting-list order.
   They exist so the Parent Interview arrives with its yes/no questions already
   answered (PI_INTERVIEW_PREFILL in pi-interview-schema.js maps each one, by the
   column name below, which is also the key /api/student-intake returns).
   [column, request-body key, SQL type]. One list drives the migration, the insert and
   both reads, so a new question is added here once. */
const PE_INTERVIEW_COLUMNS = [
    ['ChildNickname', 'childNickname', 'NVARCHAR(60)'],
    ['PregnancyIssue', 'pregnancyIssue', 'NVARCHAR(10)'],
    ['FeedingDifficulty', 'feedingDifficulty', 'NVARCHAR(10)'],
    ['Respirator', 'respirator', 'NVARCHAR(10)'],
    ['Medications', 'medications', 'NVARCHAR(10)'],
    ['HearingProblem', 'hearingProblem', 'NVARCHAR(10)'],
    ['VisionProblem', 'visionProblem', 'NVARCHAR(10)'],
    ['DevelopmentalConcern', 'developmentalConcern', 'NVARCHAR(10)'],
    ['InChildCare', 'inChildCare', 'NVARCHAR(10)'],
    ['PlaysWithOthers', 'playsWithOthers', 'NVARCHAR(10)'],
    ['EnoughToEat', 'enoughToEat', 'NVARCHAR(10)'],
    ['FreshFoodAccess', 'freshFoodAccess', 'NVARCHAR(10)'],
    ['Transportation', 'transportation', 'NVARCHAR(10)'],
    ['ParentStudent', 'parentStudent', 'NVARCHAR(10)'],
    ['CurrentPregnancy', 'currentPregnancy', 'NVARCHAR(10)'],
    ['HowHeard', 'howHeard', 'NVARCHAR(60)']
];
function preEnrollInterviewEnsureSQL() {
    return PE_INTERVIEW_COLUMNS.map(([c, , t]) =>
        `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='${c}') ALTER TABLE PreEnrollment ADD ${c} ${t};`).join('\n');
}
// SELECT list for the reads, aliased to the column name. `p` is the PreEnrollment alias.
function preEnrollInterviewCols() {
    return PE_INTERVIEW_COLUMNS.map(([c]) => `REPLACE(ISNULL(p.${c},''),'|','/') AS ${c}`).join(',')
        /* The other children on the same application: same parent email, a different
           child. "Name~DOB;Name~DOB". Feeds the interview's sibling list. */
        /* STRING_AGG, NOT "FOR XML PATH ... .value()": an XML data-type method needs
           QUOTED_IDENTIFIER ON, and sqlcmd runs with it OFF, so the XML version failed
           the whole intake read with Msg 1934 and every interview opened unfilled
           (Dec 2026). STRING_AGG has no such requirement (SQL Server 2017+). */
        + `,REPLACE(ISNULL((SELECT STRING_AGG(CAST(sib.Entry AS NVARCHAR(MAX)), ';') FROM (
              SELECT DISTINCT LTRIM(RTRIM(ISNULL(s.ChildName,'')))+'~'+ISNULL(s.ChildBirthDate,'') AS Entry
              FROM PreEnrollment s
              WHERE s.Id<>p.Id AND NULLIF(LTRIM(RTRIM(p.Email)),'') IS NOT NULL AND s.Email=p.Email
                AND LOWER(LTRIM(RTRIM(ISNULL(s.ChildName,''))))<>LOWER(LTRIM(RTRIM(ISNULL(p.ChildName,''))))
                AND NULLIF(LTRIM(RTRIM(s.ChildName)),'') IS NOT NULL
          ) sib),''),'|','/') AS Siblings`;
}
const PE_INTERVIEW_KEYS = PE_INTERVIEW_COLUMNS.map(([c]) => c).concat(['Siblings']);

function parentInterviewEnsureSQL() {
    let sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ParentInterviews')
    CREATE TABLE ParentInterviews (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StudentId INT NOT NULL,
        InterviewDate NVARCHAR(20),
        ParentGoals NVARCHAR(MAX),
        ParentConcerns NVARCHAR(MAX),
        ChildStrengths NVARCHAR(MAX),
        ParentSignature NVARCHAR(200),
        StaffSignature NVARCHAR(200),
        Notes NVARCHAR(MAX),
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
`;
    for (const [name, type] of PARENT_INTERVIEW_ADDED_COLUMNS) {
        sql += `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='ParentInterviews' AND COLUMN_NAME='${name}') ALTER TABLE ParentInterviews ADD ${name} ${type};\n`;
    }
    // Parent portal signatures are JPEG data URLs, not short printed names.
    sql += `IF EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='ParentInterviews' AND COLUMN_NAME='ParentSignature' AND CHARACTER_MAXIMUM_LENGTH <> -1)
    ALTER TABLE ParentInterviews ALTER COLUMN ParentSignature NVARCHAR(MAX);\n`;
    sql += schoolYearColumnSQL('ParentInterviews');
    return sql;
}

// ── ProgramCompliance schema ──
// Key/value store, one row per (school year, field). The PICC panel writes a
// status, a date and a free-text note per checklist item, and a 200-char note
// would truncate, so FieldValue widens to MAX. FieldName stays NVARCHAR(50)
// because it sits inside UQ_Compliance and widening it would mean dropping and
// rebuilding that constraint; item keys are validated against 50 instead.
const COMPLIANCE_FIELD_NAME_MAX = 50;

// ── Staff schema ──
// Staff records were previously held in browser localStorage on staff-cards.html,
// which meant credential data existed only in one browser and a version bump in
// that page silently reset it to hardcoded defaults. They live here now because
// four other things depend on them: the PAS qualification worksheets, PICC CB6
// (classroom staff qualifications) and PI9 (professional development plans), the
// ExceleRate training thresholds, and CB4 staff-to-classroom ratios.
//
// ReviewedBy/ReviewedDate exist because the seed data was machine-extracted from
// Gateways PDFs and needs a human to confirm it before it backs a compliance
// claim. Unreviewed is the honest default.
function staffEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='Staff')
    CREATE TABLE Staff (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        Name NVARCHAR(200) NOT NULL,
        Role NVARCHAR(200),
        Program NVARCHAR(40),
        Classroom NVARCHAR(100),
        Fte NVARCHAR(10),
        Education NVARCHAR(100),
        EceCredentials NVARCHAR(300),
        Gateways NVARCHAR(200),
        ExperienceYears NVARCHAR(20),
        RegistryId NVARCHAR(40),
        Notes NVARCHAR(MAX),
        Active BIT DEFAULT 1,
        ReviewedBy NVARCHAR(200),
        ReviewedDate NVARCHAR(20),
        StaffGroup NVARCHAR(40),
        SecondaryClassroom NVARCHAR(100),
        SemesterHoursTotal NVARCHAR(20),
        SemesterHoursEce NVARCHAR(20),
        TranscriptOnFile NVARCHAR(20),
        PdHoursYtd NVARCHAR(20),
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
GO
/* Added after the table shipped, so existing databases need the column too.
   Separates the ownership group from classroom staff. It matters beyond display:
   the ExceleRate credential thresholds are proportions of TEACHING staff, and
   counting owners and administrators in that denominator would understate them. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='StaffGroup')
    ALTER TABLE Staff ADD StaffGroup NVARCHAR(40);
GO
/* A second room the person is SCHEDULED to teach in part time, distinct from the
   irregular fill-in cover that is deliberately not tracked. It has to be a real
   place on the schedule, because that is what lets a credential be counted: the
   ExceleRate infant/toddler requirement is about staff working with infants and
   toddlers, and unscheduled cover would not support the claim.

   Staff appear on the PAS teaching worksheet for both rooms. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='SecondaryClassroom')
    ALTER TABLE Staff ADD SecondaryClassroom NVARCHAR(100);
GO
/* Semester hours off the official transcript, and whether the Registry has it.

   The PAS Teaching Staff Qualifications worksheet asks for general and ECE
   semester hours per person, and until now nothing held them, so every worksheet
   printed with those columns blank. They also explain a gap that cost real
   credential levels here: Sue Engel has 53 earned hours including an infant and
   toddler course, none of which reached Gateways, so her registry record shows a
   high school diploma only. Tracking whether the transcript is on file makes that
   kind of omission visible instead of invisible. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='SemesterHoursTotal')
    ALTER TABLE Staff ADD SemesterHoursTotal NVARCHAR(20);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='SemesterHoursEce')
    ALTER TABLE Staff ADD SemesterHoursEce NVARCHAR(20);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='TranscriptOnFile')
    ALTER TABLE Staff ADD TranscriptOnFile NVARCHAR(40);
GO
/* Widened from NVARCHAR(20). One of the two values the staff card offers,
   'On file with Gateways', is 21 characters, so SQL Server rejected the UPDATE that
   carried it — and because a staff save sends every field at once, the rejection took
   the whole save with it. The API still answered {"success":true}, so it looked saved
   and was not. Found while recording Sara Holliday's transcript hours: the hours and
   notes in the same request vanished too.

   Worth noting the shape of the bug rather than just the width: a silent failure on
   one field discarding an entire save is the kind of thing that shows up months later
   as "the site lost my qualifications". */
IF EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_NAME='Staff' AND COLUMN_NAME='TranscriptOnFile'
             AND CHARACTER_MAXIMUM_LENGTH < 40)
    ALTER TABLE Staff ALTER COLUMN TranscriptOnFile NVARCHAR(40);
GO
/* Professional development clock hours in the current school year.

   ExceleRate asks for 20 hours a year per classroom teaching staff member. The
   StaffTraining table records WHICH trainings were completed but carries no hour
   count, so the total cannot be derived from it. Held as a running total the
   director maintains, rather than computed, because PD comes from many sources
   (Gateways, in-house, conferences) that will never all be itemised here. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='PdHoursYtd')
    ALTER TABLE Staff ADD PdHoursYtd NVARCHAR(20);
GO
/* Which CALENDAR year the PD hours above belong to.

   The 20-hour expectation runs on the actual year, not the school year — the
   centre is open year round and serves children who are PI, PFA or neither, so
   PAS and ExceleRate are centre-wide and calendar-based while the PI and PFA
   school-year clocks are a separate thing entirely.

   Without this column a stored total has no year attached, so on 1 January last
   year's hours would keep reading as though they were current. Hours only count
   toward the requirement when this matches the present calendar year. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='PdHoursYear')
    ALTER TABLE Staff ADD PdHoursYear NVARCHAR(10);
GO
/* Training contact hours broken out by Gateways Content Area, from the PDR's
   Section Three summary table, stored as a compact JSON string such as
   {"HGD":23,"HSW":12,"OA":3,"CPD":5,"IRE":16,"FCR":2,"PPD":2}. It drives the
   "training by competency area" guidance on the credentials tab — showing which
   areas a person already has hours in, so their next training is a deliberate
   choice rather than a guess. Written only by the PDR ingest, and only when the
   parsed breakdown reconciled with the PDR's printed total. NVARCHAR(400) is
   ample for seven short keys and numbers. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='PdContentAreas')
    ALTER TABLE Staff ADD PdContentAreas NVARCHAR(400);
GO
/* The individual college courses from the PDR's Section Two, as a JSON array of
   { nbr, name, hours }, e.g. [{"nbr":"ECE 112","name":"Growth and Development...",
   "hours":3}]. It lets the credential card map coursework to the Gateways content
   areas each course covers (via the course->area map in credential-framework.js),
   so an area can be shown as college-covered even though the PDR does not itself tag
   courses by area. Written only by the PDR ingest.
   NVARCHAR(MAX): it was 2000, which held a dozen courses but not Keyona's 24 (a Bachelor's
   and an Associate's), so applying her PDR failed with "String or binary data would be
   truncated" (Msg 2628). An existing 2000-wide column is widened in place; nothing is lost. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='PdCourses')
    ALTER TABLE Staff ADD PdCourses NVARCHAR(MAX);
ELSE IF EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='PdCourses'
                AND CHARACTER_MAXIMUM_LENGTH <> -1)
    ALTER TABLE Staff ALTER COLUMN PdCourses NVARCHAR(MAX);
GO
/* ── Per-staff sign-in ──

   Until now the site had one shared password and therefore no idea WHO was using
   it. That was tolerable while every page showed the same centre-wide compliance
   data, and stopped being tolerable once a staff member can open their own file:
   W4s and background check authorisations carry social security numbers, dates of
   birth and home addresses, so "which person is asking" has to be answerable
   before those can be served.

   Only a hash is stored, never the password. Scrypt with a per-row random salt,
   so two people who choose the same password do not collide, and a copy of the
   database does not hand over anyone's password.

   MustChangePassword starts at 1 because the first credential is derived from the
   person's own name (FirstnameL). That is deliberately guessable — it exists so
   the system can be handed out on day one without a password conversation for
   each of fourteen people — which is exactly why it must not survive first use.
   Every colleague can work out that value on sight, so while it stands it is an
   enrolment code and not a secret.

   These columns are deliberately NOT in STAFF_COLUMNS. That list drives the
   staff SELECT, INSERT and UPDATE together, so adding them there would publish
   the hash through GET /api/staff and let anyone overwrite it through the PUT. */
/* The name typed at sign-in, seeded from the same FirstnameL rule as the first
   password but stored rather than derived. It has to be stable: a derived login
   name would change the day someone's surname does, and one already has — the
   record reads Paige Holliday while her transcript is filed as Paige Turner. A
   stored value also lets a collision be resolved by hand, which a rule cannot. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='LoginName')
    ALTER TABLE Staff ADD LoginName NVARCHAR(80);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='PasswordHash')
    ALTER TABLE Staff ADD PasswordHash NVARCHAR(300);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='PasswordSalt')
    ALTER TABLE Staff ADD PasswordSalt NVARCHAR(120);
GO
/* Defaults to 1 so every row that predates this column — which is all of them —
   is treated as still holding its enrolment code and is made to change it. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='MustChangePassword')
    ALTER TABLE Staff ADD MustChangePassword BIT DEFAULT 1;
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='PasswordSetDate')
    ALTER TABLE Staff ADD PasswordSetDate NVARCHAR(30);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='LastLoginDate')
    ALTER TABLE Staff ADD LastLoginDate NVARCHAR(30);
GO
/* The ID-based link to the person's PRIMARY classroom: Staff.RoomNumber ->
   dimClassrooms.RoomNumber. This REPLACES matching on the Classroom NAME, so a
   room can be renamed in one place (dimClassrooms.Room) and every page follows.
   Classroom (text) is kept as a human-readable mirror the server refreshes from
   dimClassrooms whenever the link or the room name changes — it is no longer the
   source of truth, just a label. Nullable: a Director with no room is NULL.
   Existing rows are backfilled once by Internal/migrate_staff_roomnumber.sql
   (reviewed against production); this ALTER only guarantees the column exists. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='RoomNumber')
    ALTER TABLE Staff ADD RoomNumber INT NULL;
GO
/* The SECONDARY (part-time) room link, mirror of SecondaryClassroom, same design as
   RoomNumber above. Teacher 2 of a room in the staffing chart is that room as a
   person's secondary. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='SecondaryRoomNumber')
    ALTER TABLE Staff ADD SecondaryRoomNumber INT NULL;
-- Rooms a person covers as BACKUP (comma list of RoomNumbers), beyond Teacher 1/2.
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='BackupRoomNumbers')
    ALTER TABLE Staff ADD BackupRoomNumbers NVARCHAR(100);
-- Last day worked, set when a person is marked inactive from the staff portal.
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='Staff' AND COLUMN_NAME='InactiveDate')
    ALTER TABLE Staff ADD InactiveDate NVARCHAR(20);
`;
}

// Columns the staff endpoints read and write, in one place so the SELECT, the
// INSERT and the UPDATE cannot drift apart.
const STAFF_COLUMNS = [
    ['Name', 'name'], ['Role', 'role'], ['Program', 'program'], ['Classroom', 'classroom'],
    ['Fte', 'fte'], ['Education', 'education'], ['EceCredentials', 'eceCredentials'],
    ['Gateways', 'gateways'], ['ExperienceYears', 'experienceYears'], ['RegistryId', 'registryId'],
    ['Notes', 'notes'], ['ReviewedBy', 'reviewedBy'], ['ReviewedDate', 'reviewedDate'],
    ['StaffGroup', 'staffGroup'], ['SecondaryClassroom', 'secondaryClassroom'],
    ['SemesterHoursTotal', 'semesterHoursTotal'], ['SemesterHoursEce', 'semesterHoursEce'],
    ['TranscriptOnFile', 'transcriptOnFile'], ['PdHoursYtd', 'pdHoursYtd'],
    ['PdHoursYear', 'pdHoursYear'], ['PdContentAreas', 'pdContentAreas'],
    ['PdCourses', 'pdCourses'],
    /* The ID-based primary-room link. It is an INT, not text, so the shared value
       builder (which quotes everything via esc) is NOT used for it — the staff
       INSERT/UPDATE handlers emit it as a bare integer (or NULL) and DERIVE the
       Classroom name mirror from dimClassrooms, so Classroom is never authored by a
       client and can never drift from the room's real name. It is listed here only
       so GET /api/staff returns it to the pages. */
    ['RoomNumber', 'roomNumber'],
    /* The SECONDARY (part-time) room link, same ID-based design as the primary:
       SecondaryRoomNumber is the link, SecondaryClassroom its derived text mirror. In
       the Classrooms & Staffing chart, Teacher 1 of a room = that person's primary
       (RoomNumber), Teacher 2 = their secondary (SecondaryRoomNumber). */
    ['SecondaryRoomNumber', 'secondaryRoomNumber'],
    /* Rooms the person covers as backup when the room's teachers are out, as a comma
       list of RoomNumbers ("1,2,3"). Plain text through esc(); it is not a room link
       with a mirror, so a rename never needs it rewritten. Used by ExceleRate Standard 4
       for a Director/Teacher who is in classrooms 50%+ of the time (ExceleRate's own
       definition of when a Director/Teacher counts as teaching staff). */
    ['BackupRoomNumbers', 'backupRoomNumbers']
];

/* The two room links and the text column each mirrors, so the staff INSERT/UPDATE
   can treat primary and secondary identically. payloadKey is what the client sends. */
const STAFF_ROOM_LINKS = [
    { payloadKey: 'roomNumber',          linkCol: 'RoomNumber',          mirrorCol: 'Classroom' },
    { payloadKey: 'secondaryRoomNumber', linkCol: 'SecondaryRoomNumber', mirrorCol: 'SecondaryClassroom' }
];
// The text mirror columns, which the generic esc() value builder must NOT author.
const STAFF_ROOM_MIRROR_KEYS = new Set(['classroom', 'secondaryClassroom']);
const STAFF_ROOM_LINK_KEYS = new Set(STAFF_ROOM_LINKS.map(l => l.payloadKey));

/* SQL `col=...` fragments that set a room link and its text mirror together, so the
   mirror always equals the room's current name and can never be authored by a client.
   Empty/!number clears both (a person with no room in that slot). Interpolated with a
   parsed int, so nothing a client sends reaches SQL unescaped. */
function staffRoomSetSql(roomNumberRaw, link) {
    const rn = parseInt(roomNumberRaw, 10);
    if (isNaN(rn)) return [`${link.linkCol}=NULL`, `${link.mirrorCol}=NULL`];
    return [
        `${link.linkCol}=${rn}`,
        `${link.mirrorCol}=(SELECT Room FROM dimClassrooms WHERE RoomNumber=${rn})`
    ];
}

/* What a staff member may change on their OWN record. Everything else on the card
   stays with the director.

   The split is by who the fact belongs to. A person knows their own transcript,
   registry number and credential levels, and chasing them for those beats the
   director transcribing fourteen sets of them — that gap is real, seven of ten
   teaching records have no semester hours at all.

   Role, classroom, FTE, programme and staff group are assignments rather than
   facts about the person, so they are not self-service: someone moving themselves
   into a classroom would change the ratio and credential calculations that the
   ExceleRate and PAS figures are built from.

   Notes is excluded on purpose too. It carries the verification trail — who
   checked a credential and when — so it is evidence about the record rather than
   part of it. */
const STAFF_SELF_EDITABLE = new Set([
    'education', 'eceCredentials', 'gateways', 'registryId', 'experienceYears',
    'semesterHoursTotal', 'semesterHoursEce', 'transcriptOnFile',
    'pdHoursYtd', 'pdHoursYear'
]);

/* ── A staff member's own files ─────────────────────────────────────────────

   The personnel folders live in the document library on the server, under Staff:
   transcripts, Gateways education reports, applications, W4s, background check
   authorisations, goal plans and work history forms.

   Which file belongs to whom is recorded explicitly, in a table, and never
   decided by reading the filename at the moment someone asks. That is the whole
   design, and the reason is that the filenames cannot carry the answer:

     - "Transcript - Paige Turner.pdf" belongs to the person the record now calls
       Paige Holliday. Only a human knows that.
     - "Transcript - Janelle Poenetske.pdf" is Janell Poenitske, misspelt in both
       halves of the name.
     - Eight files are spelled "Transcipt".
     - There are transcripts for Hannah Engel, Khrystynna Holyk and Raquel Smith,
       none of whom are on the current roster.

   A fuzzy match good enough to catch those is also loose enough to hand one
   person another person's W4, and a W4 carries a social security number. So the
   filename is used only to PROPOSE a link for the director to confirm, and an
   unconfirmed file is shown to nobody but the director. */
function staffFileLinksEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='StaffFileLinks')
    CREATE TABLE StaffFileLinks (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StaffId INT NOT NULL,
        RelPath NVARCHAR(500) NOT NULL,
        LinkedBy NVARCHAR(200),
        LinkedDate NVARCHAR(30),
        CreatedAt DATETIME DEFAULT GETDATE(),
        CONSTRAINT UQ_StaffFileLink UNIQUE(RelPath)
    );
GO
/* Confirmed or Pending.

   A document the director filed is confirmed by the act of filing it. One a member
   of staff hands in themselves is pending until somebody looks at it, which is the
   same rule the self-reported qualifications follow: staff supply, the office
   confirms. It matters because these files back compliance claims — a transcript
   nobody has opened should not read as verified evidence.

   Read as ISNULL(Status,'Confirmed') rather than backfilled with an UPDATE, so no
   write happens on a read path. Every row that predates this column was filed by
   the director, so confirmed is the correct reading of a null. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffFileLinks' AND COLUMN_NAME='Status')
    ALTER TABLE StaffFileLinks ADD Status NVARCHAR(20);
GO
/* Who handed it in, when. Kept because "Molly uploaded this on the 9th" is the
   answer to "where did this come from", and an unattributed file in a personnel
   folder is worth less than one with a name on it. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffFileLinks' AND COLUMN_NAME='UploadedBy')
    ALTER TABLE StaffFileLinks ADD UploadedBy NVARCHAR(200);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffFileLinks' AND COLUMN_NAME='UploadedDate')
    ALTER TABLE StaffFileLinks ADD UploadedDate NVARCHAR(30);
`;
}

/* Which categories a member of staff may hand in themselves.

   Transcripts and Gateways reports only. Both are documents the person obtains
   from a third party and the office is chasing them for, so self-service removes a
   real bottleneck — seven of ten teaching records have no semester hours because
   nobody has the transcript.

   W4s and background check authorisations are deliberately absent. Those are
   onboarding paperwork the centre collects and holds, and an upload box for them
   invites somebody to put a social security number somewhere nobody expected it to
   be. Goal plans and work history are absent too, because they are forms filled in
   on screen rather than documents brought from elsewhere. */
const STAFF_UPLOADABLE = {
    transcript: 'Staff Transcripts',
    gateways: 'Staff Gateways Education Reports'
};

// What a staff member is allowed to hand in, by extension. A transcript arrives as
// a PDF or a photograph of one; nothing here needs to be executable.
const STAFF_UPLOAD_EXTS = ['.pdf', '.jpg', '.jpeg', '.png'];
const STAFF_UPLOAD_MAX_BYTES = 15 * 1024 * 1024;

/* The Staff folder inside the library, and the categories within it.

   Listed explicitly rather than by walking whatever is there, so a folder added
   later for something that is not a personnel file cannot start appearing on
   people's pages on its own. Anything outside this list is reported to the
   director as unrecognised instead. */
const STAFF_DOC_ROOT_FOLDER = 'Staff';

/* The top folder that holds one permanent sub-folder per enrolled child. Sits beside
   "Staff" in the library so a child's own documents (permission slip, weighted
   eligibility form, screenings) have one home that does not depend on a monitoring
   visit having been set up for the year. See childFolder(). */
const CHILD_FILES_ROOT_FOLDER = 'Child Files';
const STAFF_DOC_CATEGORIES = [
    ['Staff Transcripts', 'Transcript'],
    ['Staff Gateways Education Reports', 'Gateways education report'],
    ['Staff PDRs', 'Professional Development Record'],
    ['Staff Applications', 'Application'],
    ['Staff Work History Forms', 'Work history form'],
    ['Staff Goal Plans', 'Goal plan'],
    ['Staff W4s', 'W4'],
    ['Staff Authorization for Background Check', 'Background check authorisation'],
    ['Staff Personnel Activity Reports', 'Personnel activity report']
];

/* Every file under Staff, with the category it came from.
   Returns { ok, files } so a missing library is distinguishable from an empty one. */
function listStaffFolderFiles() {
    const DOC_ROOT = findDocRoot();
    if (!DOC_ROOT) return { ok: false, error: 'The document library is not reachable from the server.' };
    const base = path.join(DOC_ROOT, STAFF_DOC_ROOT_FOLDER);
    if (!fs.existsSync(base)) {
        return { ok: false, error: 'No "' + STAFF_DOC_ROOT_FOLDER + '" folder in the document library.' };
    }
    const files = [];
    STAFF_DOC_CATEGORIES.forEach(([folder, label]) => {
        const dir = path.join(base, folder);
        if (!fs.existsSync(dir)) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        entries.forEach(e => {
            if (!e.isFile()) return;
            files.push({
                name: e.name,
                category: label,
                folder: folder,
                rel: (STAFF_DOC_ROOT_FOLDER + '/' + folder + '/' + e.name)
            });
        });
    });
    return { ok: true, files: files };
}

/* File a PDR into the person's "Staff PDRs" folder and link it as theirs, so the
   most recent one can be opened later. Called from the PDR preview: the PDR is the
   person's own document whether or not the record update is applied, and this is the
   same file-on-upload rule transcripts and Gateways reports follow. Never overwrites
   — a newer PDR is a new dated file, so every version pulled stays on disk. Returns
   { ok, rel, name } or { ok:false, error }. Failure here must not fail the preview,
   so the caller treats it as best-effort. */
function fileStaffPdr(staffId, personName, fileData) {
    const DOC_ROOT = findDocRoot();
    if (!DOC_ROOT) return { ok: false, error: 'library not reachable' };
    const folder = 'Staff PDRs';
    const destDir = path.join(DOC_ROOT, STAFF_DOC_ROOT_FOLDER, folder);
    try {
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
    } catch (e) {
        return { ok: false, error: e.message };
    }
    const safePerson = String(personName || ('Staff ' + staffId)).replace(/[^A-Za-z0-9 ]/g, '').trim()
        || ('Staff ' + staffId);
    const stamp = new Date().toISOString().slice(0, 10);
    const base = safePerson + ' - PDR pulled ' + stamp;
    let fileName = base + '.pdf';
    let n = 2;
    while (fs.existsSync(path.join(destDir, fileName))) { fileName = base + ' (' + n + ').pdf'; n++; }
    try {
        fs.writeFileSync(path.join(destDir, fileName), fileData);
    } catch (e) {
        return { ok: false, error: e.message };
    }
    const rel = STAFF_DOC_ROOT_FOLDER + '/' + folder + '/' + fileName;
    // Confirmed, not Pending: an admin or the person themselves uploaded it here on
    // purpose, unlike a staff hand-in that the office still has to check.
    const w = runSQL(staffFileLinksEnsureSQL() + 'GO\n'
        + `DELETE FROM StaffFileLinks WHERE RelPath=${esc(rel)};\n`
        + `INSERT INTO StaffFileLinks (StaffId, RelPath, Status, UploadedBy, UploadedDate)`
        + ` VALUES (${parseInt(staffId, 10)}, ${esc(rel)}, ${esc('Confirmed')}, ${esc(personName || '')},`
        + ` ${esc(new Date().toISOString())})`);
    if (!w.ok) return { ok: false, error: w.error };
    return { ok: true, rel: rel, name: fileName };
}

/* Levenshtein distance, capped: anything past the cap is simply "too different"
   and the exact number does not matter. Hand-rolled because this project takes no
   dependencies, and it is only ever run over short name tokens. */
function editDistance(a, b, cap) {
    a = String(a || ''); b = String(b || '');
    if (Math.abs(a.length - b.length) > cap) return cap + 1;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        let best = i;
        for (let j = 1; j <= b.length; j++) {
            cur[j] = Math.min(
                prev[j] + 1,
                cur[j - 1] + 1,
                prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
            );
            if (cur[j] < best) best = cur[j];
        }
        if (best > cap) return cap + 1;
        prev = cur;
    }
    return prev[b.length];
}

function nameWords(s) {
    return String(s || '').toLowerCase().replace(/[^a-z]+/g, ' ')
        .split(' ').filter(w => w.length > 1);
}

/* How well a filename appears to name this staff member, as something a person
   can read and agree or disagree with. Never used to grant access on its own.

   'firm'  — both names present, allowing a letter or two of misspelling
   'weak'  — only the first name matches
   null    — no reason to connect them */
function proposeStaffMatch(fileName, staffName) {
    const fileWords = nameWords(fileName);
    const parts = nameWords(staffName);
    if (!fileWords.length || !parts.length) return null;
    const first = parts[0];
    const last = parts.length > 1 ? parts[parts.length - 1] : '';

    const near = (target) => fileWords.some(w =>
        w === target
        || (target.length >= 5 && (w.startsWith(target) || target.startsWith(w)))
        || editDistance(w, target, target.length >= 6 ? 2 : 1) <= (target.length >= 6 ? 2 : 1));

    const firstHit = near(first);
    if (!firstHit) return null;
    if (last && near(last)) return { confidence: 'firm', why: 'first and last name both match' };
    return { confidence: 'weak', why: 'first name matches, surname does not' };
}

/* Files that have been decided on, as { rel: { staffId, status, uploadedBy } }.

   Staff id '0' is the sentinel for "not anybody's personnel file" — real ids start
   at 1, so it cannot collide with a person. */
function staffFileLinkMap() {
    const r = runSQLRows(
        `SELECT StaffId, RelPath, ISNULL(Status,'Confirmed') AS Status,
                ISNULL(UploadedBy,'') AS UploadedBy, ISNULL(UploadedDate,'') AS UploadedDate
         FROM StaffFileLinks`,
        staffFileLinksEnsureSQL() + 'GO\n');
    if (!r.ok) return { ok: false, error: r.error };
    const byPath = {};
    r.rows.forEach(row => {
        byPath[String(row.RelPath)] = {
            staffId: String(row.StaffId),
            status: String(row.Status || 'Confirmed'),
            uploadedBy: String(row.UploadedBy || ''),
            uploadedDate: String(row.UploadedDate || '')
        };
    });
    return { ok: true, byPath: byPath };
}

// The link for one path, or null. Keeps the shape checks in one place.
function staffFileLinkFor(links, rel) {
    return Object.prototype.hasOwnProperty.call(links.byPath, rel) ? links.byPath[rel] : null;
}

/* One-time migration payload: the staff list that used to be hardcoded in
   staff-cards.html as DEFAULT_STAFF. Inserted only when the table is empty, so
   it runs once and never overwrites the director's later edits. Registry IDs
   have been lifted out of the free-text notes into their own column; the notes
   are kept verbatim because they carry the verification trail.

   Safe to delete this constant once the table is populated in production. */
const STAFF_SEED = [
    { name: 'Keyona Hentz', role: 'Teacher', program: 'PFA', roomNumber: 6, fte: '1.0', education: "Bachelor's", eceCredentials: 'ECE Level 5, IT Level 4, Director Level I', gateways: 'ECE Credential - Level 5', experienceYears: '9.5', registryId: 'N285894', notes: "Holds a Director Level I credential and serves as PFA Director for the grant, but her role here is Teacher. Bachelor's ECE (Univ of Arizona Global, 2020). Associate's ECE (SWIC, 2016). Prior: Toddle Town Inc IT (5/2015-5/2018, 6,240 hrs) + Preschool (3/2020-5/2022, 4,160 hrs), Belleville PS Dist 118 IT (08/22-08/24, 2,340 hrs). Current: CofP since 2/2024 - PFA Teacher + Director (teaching 520 hrs + admin 2,050 hrs thru 03/2025, continuing). Total ~9.5 yrs as of 08/2026." },
    { name: 'Madeline Muir', role: 'Assistant Teacher', program: 'PFA', roomNumber: 6, fte: '1.0', education: 'High School/GED', eceCredentials: 'ECE Level 1', gateways: 'ECE Credential - Level 1', experienceYears: '3.5', registryId: 'N559187', notes: 'HS Diploma (Waterloo HS, 2012). ECE Level 1 (2/20/2025). Prior: Together We Grow - Asst Teacher Infant room (01/2023-05/2023, 4,160 hrs). Current: CofP since 01/2024.' },
    { name: 'Lindsey Runyon', role: 'Teacher', program: 'INCCRA', roomNumber: 3, fte: '1.0', education: "Associate's", eceCredentials: 'ECE Level 1', gateways: 'ECE Credential - Level 1', experienceYears: '14', registryId: 'N171961', notes: "Associate's ECC (SWIC, 2011). At CofP since 4/2/2012. Moved from Pre-School 2 to the Toddler room for 2026-2027. 40hrs/wk. Pending: ECE & IT (Missing Documents)." },
    { name: 'Tara Goldsmith', role: 'Teacher', program: 'PI', roomNumber: 1, fte: '1.0', education: 'High School/GED', eceCredentials: 'ECE Level 1, CDA', gateways: 'ECE Credential - Level 1', experienceYears: '14', registryId: 'N230823', notes: 'HS Diploma (Belleville West, 2004). At CofP since 10/15/2012. 40hrs/wk x 12+ yrs = 24,900+ hrs. Now the Infant Room Teacher (no longer floating). Holds a CDA. Pending: Director, ECE, IT.' },
    { name: 'Paige Turner', role: 'Teacher', program: 'PI', roomNumber: 2, fte: '.75', education: 'High School/GED', eceCredentials: '', gateways: '', experienceYears: '10', registryId: 'N452129', notes: 'HS Diploma (Litchfield Senior HS, 2013). At CofP since 1/2016 as Infant/Toddler Teacher. 32hrs/wk x 8+ yrs = 13,312+ hrs. Verified by Megan Nooney 12/16/2024. No Gateways credential yet.' },
    { name: 'Janell Poenitske', role: 'Teacher', program: 'PI', roomNumber: 7, fte: '1.0', education: 'Some College', eceCredentials: 'ECE Level 1', gateways: 'ECE Credential - Level 1', experienceYears: '12', registryId: 'N147146', notes: "Teacher in the 2 & 3 Year Olds room (formerly Pre-School 2) for 2026-2027. Pursuing a Director credential, but her role here is Teacher. HS Diploma (Providence HS, 1994). Coursework: Bachelor's Music (SIUE). Prior: Together We Grow (9/2023, 1,040 hrs), Magic Building Blocks (9/09-12/2010, 4,640 hrs), First Baptist/Early Years (10/2015-2/2023, 15,184 hrs). Current: CofP since 6/3/2024. Pending: Director, IT, ECE." },
    { name: 'Sue Engel', role: 'Teacher', program: 'PI', roomNumber: 2, fte: '.75', education: 'High School/GED', eceCredentials: 'ECE Level 1', gateways: 'ECE Credential - Level 1', experienceYears: '37', registryId: 'N278509', notes: 'HS Diploma (Belleville West, 1982). At CofP since 5/1988. 30hrs/wk x 36+ yrs = 56,160+ total hrs. Preschool/Toddler - care, feed, daily activities. Pending: ECE & IT.' },
    { name: 'Renee Nier', role: 'Assistant Teacher', program: 'PI', roomNumber: 4, fte: '1.0', education: '', eceCredentials: '', gateways: '', experienceYears: '', registryId: '', notes: 'Sole staff member in the Toddlers / 2 Year Olds room as of 2026-2027. Not in Gateways report as of 2/24/2025 — qualifications still need gathering.' },
    /* No roomNumber on purpose: Megan is Director only as of 2026-2027, with no
       assigned room, so both RoomNumber and the Classroom mirror seed as NULL. That
       keeps her off the teaching staff worksheets — her qualifications belong on the
       Administrator Qualifications worksheet. */
    { name: 'Megan Nooney', role: 'Director', program: 'PI', fte: '1.0', education: "Associate's", eceCredentials: 'ECE Level 1, Gold IT2, Autism 101', gateways: 'ECE Credential - Level 1', experienceYears: '17.5', registryId: 'N179660', notes: "Director only as of 2026-2027, no assigned classroom. Associate's ECE (SWIC, 2012). At CofP since 01/2009. Prior teaching: 40hrs/wk x 15+ yrs = 31,200+ hrs - lead teacher preschool, curriculum, schedules. Admin: Director since 01/2009 - staff, files, admin, filling classrooms. Pending: IT, ECE, Director (Awaiting Work Exp). Gold IT2 (1/2024)." },
    /* eceCredentials is the bare token 'CDA' on purpose. The card editor matches
       /^CDA$/ to tick its checkbox, so "CDA (Infant/Toddler)" would fall through to
       the free-text "other credentials" box and the checkbox would read as unticked.
       The setting is recorded in the notes instead, which is where the other
       credential detail lives. Gateways stays blank: the CDA is not a Gateways
       credential and hers has not come through yet. */
    { name: 'Molly Ellis', role: 'Teacher', program: 'PI', roomNumber: 5, fte: '', education: '', eceCredentials: 'CDA', gateways: '', experienceYears: '', registryId: '', notes: 'New teacher for 2026-2027, took over the 2 Year Olds room from Janell Poenitske. Holds an Infant/Toddler CDA — the setting covers birth to 36 months, which includes the 2 Year Olds room she is in. Gateways submission still pending, so no ECE or IT level yet. Still needed: education level, semester hours, prior experience, Registry ID and start date.' },
    /* Ownership group. Taken from the Gateways Staff Education and Credentials
       report of 9/6/2026, which is the source of truth for names, degrees and
       credential levels. Grouped separately from classroom staff because the
       ExceleRate credential thresholds are proportions of teaching staff. */
    { name: 'Pamela Holliday', role: 'Director', program: 'n/a', roomNumber: 8, fte: '', education: "Master's", eceCredentials: 'ECE Level 5', gateways: 'ECE Credential - Level 5', experienceYears: '21', registryId: 'N52689', staffGroup: 'Ownership', notes: 'Ownership group. Gateways 9/6/2026: Director/Early Childhood Teacher, position code 16 Director/Administrator (multi site), serves School-Age, at CofP since 1/3/2005. HS (Collinsville 1967), Bachelor\u2019s Special Education (SIU Carbondale 1971), Master\u2019s Special Education (SIUE 1976). ECE Level 1 (9/13/2017), ECE Level 5 (3/25/2025). Pending: Illinois Director Credential (Awaiting Work Experience).' },
    { name: 'Clete Holliday', role: 'Administrator', program: 'n/a', fte: '', education: "Bachelor's", eceCredentials: '', gateways: '', experienceYears: '', registryId: 'N297190', staffGroup: 'Ownership', notes: 'Ownership group, no classroom assignment. Gateways 9/6/2026: Manager LLC, position code 1 Director/Administrator (one site), age served Not Applicable, since 1/1/2025. Associate\u2019s and Bachelor\u2019s Electrical Engineering. No Gateways credentials. REGISTRY MEMBERSHIP EXPIRED \u2014 needs renewal.' },
    { name: 'Jeremy Holliday', role: 'Assistant Teacher', program: 'n/a', roomNumber: 8, fte: '', education: 'High School/GED', eceCredentials: 'ECE Level 1', gateways: 'ECE Credential - Level 1', experienceYears: '11', registryId: 'N279427', staffGroup: 'Ownership', notes: 'Ownership group. Gateways 9/6/2026: Assistant Child Care Worker, position code 5 Assistant Teacher, serves Preschool, at CofP since 1/5/2015. HS (Belleville West 2001). ECE Level 1 (10/13/2017).' },
    { name: 'Sara Holliday', role: 'Teacher', program: 'n/a', roomNumber: 8, fte: '', education: 'Some College', eceCredentials: 'ECE Level 1', gateways: 'ECE Credential - Level 1', experienceYears: '26', registryId: 'N236163', staffGroup: 'Ownership', notes: 'Ownership group. Gateways 9/6/2026: Early Childhood Teacher, position code 4 Teacher, serves Infants and Preschool, at CofP since 5/1/2000 (position since 5/1/2008). HS (Belleville West 2000), coursework toward Associate\u2019s and Bachelor\u2019s (no degree awarded). ECE Level 1 (12/4/2017). Pending: ECE Credential and Infant Toddler Credential (both Awaiting Additional Coursework).' },
    { name: 'New Teacher', role: 'TBD', program: 'n/a', fte: '', education: '', eceCredentials: '', gateways: '', experienceYears: '', registryId: '', notes: 'Placeholder for new hire' }
];

function staffSeedSQL() {
    /* The seed links each teacher to a room by ID (roomNumber), never by name — the
       same rule the live editors follow. RoomNumber is emitted as a bare int, and
       Classroom (the text mirror) is DERIVED per row from dimClassrooms so a fresh
       database is ID-based and self-consistent from the first row. A seed entry with
       no roomNumber (a Director with no room, or the "New Teacher" placeholder) gets
       NULL for both. All other columns go through the quoted esc() builder. */
    const colList = STAFF_COLUMNS
        .filter(([, key]) => !STAFF_ROOM_LINK_KEYS.has(key) && !STAFF_ROOM_MIRROR_KEYS.has(key));
    const roomCols = STAFF_ROOM_LINKS.flatMap(l => [l.linkCol, l.mirrorCol]);
    const cols = colList.map(([c]) => c).concat(roomCols).join(',');
    const rows = STAFF_SEED.map(s => {
        const vals = colList.map(([, key]) => esc(s[key]));
        STAFF_ROOM_LINKS.forEach(link => {
            const rn = parseInt(s[link.payloadKey], 10);
            if (isNaN(rn)) {
                vals.push('NULL', 'NULL');
            } else {
                vals.push(String(rn), `(SELECT Room FROM dimClassrooms WHERE RoomNumber=${rn})`);
            }
        });
        return '(' + vals.join(',') + ')';
    }).join(',\n        ');
    // Guarded on the table being empty, so this is a migration and not a reset.
    return `IF NOT EXISTS (SELECT 1 FROM Staff)
    INSERT INTO Staff (${cols}) VALUES
        ${rows};
`;
}

// ── StaffTraining schema ──
// One row per staff member per training. Backs two different requirements from
// the same data: the ExceleRate Silver thresholds (How ERS Works needs the
// director plus 50% of teaching staff, ideally one per classroom) and PICC PI9,
// which wants a professional development record for every staff member.
//
// Keyed on (StaffId, TrainingKey). A completion is cleared by deleting the row
// rather than blanking the date, so "no row" unambiguously means not done.
function staffTrainingEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='StaffTraining')
    CREATE TABLE StaffTraining (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StaffId INT NOT NULL,
        TrainingKey NVARCHAR(60) NOT NULL,
        CompletedDate NVARCHAR(20),
        EvidenceLink NVARCHAR(500),
        Notes NVARCHAR(MAX),
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
`;
}

/* ── StaffSchedule schema ──
   The weekly staff work schedule — one row per staff member per week, mirroring
   the paper schedule chart (staff grouped by classroom, a Mon-Fri shift per person,
   OFF cells, and days the centre is closed). Admins edit the whole chart on
   scheduler.html; a staff member sees only their own week on their portal.

   One row per (StaffId, WeekStart). WeekStart is the Monday of the week as an ISO
   'YYYY-MM-DD' string (NVARCHAR, like every other date here, to dodge sqlcmd locale
   issues — and ISO so it sorts lexically). Mon..Fri each hold a free-text shift
   ('6:15-4:15'), the literal 'OFF', or '' (not scheduled). NoSchoolDays is a comma
   list of day indices (0=Mon..4=Fri) the centre is closed that week — a per-WEEK
   fact, so the write path mirrors the same value onto every row of the week. */
function staffScheduleEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='StaffSchedule')
    CREATE TABLE StaffSchedule (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StaffId INT NOT NULL,
        WeekStart NVARCHAR(10) NOT NULL,
        SchoolYear NVARCHAR(20),
        Mon NVARCHAR(40),
        Tue NVARCHAR(40),
        Wed NVARCHAR(40),
        Thu NVARCHAR(40),
        Fri NVARCHAR(40),
        NoSchoolDays NVARCHAR(20),
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
GO
/* Section: which room section of the chart this person sits under THIS WEEK, when the
   director has placed them somewhere other than their own room (the "+ Add staff" line
   under a room on the Staff Scheduler). It is the scheduler's section label
   ('Infants', 'Preschool', 'Floats / Coverage' ...), not a RoomNumber, and it belongs to
   the week: the person's own room link on their staff card is never touched, and next
   week they are back in their home room unless placed again. Blank = home room. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffSchedule' AND COLUMN_NAME='Section')
    ALTER TABLE StaffSchedule ADD Section NVARCHAR(40) NULL;
GO
`;
}

/* The DEFAULT schedule: each person's usual Mon..Fri, which the Staff Scheduler's
   "Default schedule" button writes into whichever week is on screen. One row per person,
   independent of any week (StaffSchedule holds the weeks). It is set from a real week with
   the scheduler's "Update saved schedule" button, so the usual week is maintained from the
   chart staff already build rather than from a pattern hard-coded in the page. A saved row
   is used exactly as saved; the page's alternating Thursday/Friday pattern only fills in
   for someone with no row here. */
function staffScheduleDefaultEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='StaffScheduleDefault')
    CREATE TABLE StaffScheduleDefault (
        StaffId INT NOT NULL PRIMARY KEY,
        Mon NVARCHAR(40), Tue NVARCHAR(40), Wed NVARCHAR(40), Thu NVARCHAR(40), Fri NVARCHAR(40),
        SourceWeek NVARCHAR(10),
        UpdatedAt DATETIME DEFAULT GETDATE(),
        UpdatedBy NVARCHAR(100)
    );
GO
`;
}

/* COVERAGE LINES on the Staff Scheduler: "Megan covers Infants Mon 8:00-12:00 and Preschool
   Mon 1:00-4:00". One row per (person, week, room), each with its own Mon..Fri times, kept
   apart from the person's own StaffSchedule row. A staff member who substitutes for a day is
   therefore never moved out of their own room: their own row stays exactly as it was, and the
   room they covered shows an extra line for the hours they were there. Room is one of the
   scheduler's classroom section labels. Times only: a blank day means not covering.

   Since Dec 2026 a section is one classroom from Classrooms & Staffing, keyed "R<RoomNumber>"
   (e.g. "R6"), so a new room needs no code change. The old hand-made group names are still
   accepted so older rows stay valid; the scheduler reads them as that group's first room. */
const COVERAGE_LEGACY_ROOMS = ['Infants', 'Toddlers', 'Toddler2s', 'Preschool', 'Afterschool'];
const isCoverageRoom = room => /^R\d{1,4}$/.test(room) || COVERAGE_LEGACY_ROOMS.indexOf(room) !== -1;
function staffScheduleCoverageEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='StaffScheduleCoverage')
    CREATE TABLE StaffScheduleCoverage (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StaffId INT NOT NULL,
        WeekStart NVARCHAR(10) NOT NULL,
        Room NVARCHAR(40) NOT NULL,
        SchoolYear NVARCHAR(20),
        Mon NVARCHAR(40), Tue NVARCHAR(40), Wed NVARCHAR(40), Thu NVARCHAR(40), Fri NVARCHAR(40),
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE(),
        UpdatedBy NVARCHAR(100)
    );
GO
/* A SUB who is not on the staff list: typed in on the scheduler. StaffId is 0 for these and the
   name is held here, so a one-day substitute needs no staff record. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffScheduleCoverage' AND COLUMN_NAME='SubName')
    ALTER TABLE StaffScheduleCoverage ADD SubName NVARCHAR(100) NULL;
GO
`;
}

/* ── StaffDevelopmentPlan / StaffDevelopmentGoal schemas ──
   PICC PI9 requires a written, dated Professional Development Plan for every PI
   staff member, carrying the person's name, the plan date and timelines, an
   assessment of their needs, and a description of the learning the program will
   provide. Those four things are the columns below.

   Superseded plans are kept rather than overwritten. PI9 asks for timelines, and
   a single mutable row cannot evidence progression or show a monitor that the
   mid-year review happened. The current plan is the newest row for that person
   with Status='Active'; issuing a new one marks the previous 'Superseded'.

   Note the frequency: PI9 itself states no review cadence. The annual and
   mid-year rhythm comes from the employee handbook 10.3 and the staff timeline,
   which are the centre's own policy and stricter than the regulation. */
function staffDevPlanEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='StaffDevelopmentPlan')
    CREATE TABLE StaffDevelopmentPlan (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StaffId INT NOT NULL,
        PlanDate NVARCHAR(20),
        ReviewDate NVARCHAR(20),
        PlanType NVARCHAR(30),
        SchoolYear NVARCHAR(20),
        Location NVARCHAR(120),
        SupervisorName NVARCHAR(200),
        /* Self-assessment, in the four parts the centre's own goal plan uses.
           Written by the employee, so these are never auto-filled. */
        Strengths NVARCHAR(MAX),
        GrowthAreas NVARCHAR(MAX),
        FavoriteAspect NVARCHAR(MAX),
        Frustrations NVARCHAR(MAX),
        /* One SMART goal per plan, matching the existing form rather than a
           in StaffDevelopmentGoal, each with its own mid-year review. */
        /* Three sign-off points, as the 2024-25 form has them: the plan is agreed
           at the start of the year, reviewed mid-year, and evaluated at year end.
           Each carries its own notes and two signature dates, so one sheet
           evidences the whole year rather than three separate documents. */
        InitialDate NVARCHAR(20),
        InitialNotes NVARCHAR(MAX),
        InitialStaffSigned NVARCHAR(20),
        InitialSupervisorSigned NVARCHAR(20),
        MidYearDate NVARCHAR(20),
        MidYearNotes NVARCHAR(MAX),
        MidYearStaffSigned NVARCHAR(20),
        MidYearSupervisorSigned NVARCHAR(20),
        YearEndDate NVARCHAR(20),
        YearEndNotes NVARCHAR(MAX),
        YearEndStaffSigned NVARCHAR(20),
        YearEndSupervisorSigned NVARCHAR(20),
        NeedsAssessment NVARCHAR(MAX),
        ProgramWillProvide NVARCHAR(MAX),
        LongTermGoals NVARCHAR(MAX),
        StaffSignedDate NVARCHAR(20),
        SupervisorSignedDate NVARCHAR(20),
        Status NVARCHAR(20) DEFAULT 'Active',
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='StaffDevelopmentGoal')
    CREATE TABLE StaffDevelopmentGoal (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        PlanId INT NOT NULL,
        Goal NVARCHAR(MAX),
        /* Named as the form names them: the professional development that will
           support the goal, and the measurement that will evidence completion. */
        PdSupport NVARCHAR(MAX),
        Measurement NVARCHAR(MAX),
        /* Per-goal review, which is the part that makes progression visible. The
           2024-25 form carried a review date and mid-year comment against each
           goal individually, not one comment for the whole plan. */
        MidYearReviewDate NVARCHAR(20),
        MidYearComments NVARCHAR(MAX),
        YearEndComments NVARCHAR(MAX),
        ActionSteps NVARCHAR(MAX),
        Timeline NVARCHAR(200),
        Resources NVARCHAR(500),
        Evidence NVARCHAR(500),
        Status NVARCHAR(30),
        CompletedDate NVARCHAR(20),
        SortOrder INT DEFAULT 0,
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
GO
/* Drawn signature images (JPEG data URLs), added alongside the existing signature
   DATE columns so the plan carries the actual signature, not just when it was signed.
   Guarded ALTERs because the table predates these columns in production. NVARCHAR(MAX)
   holds the data URL; the txCol/txDecode transport moves it in chunks like any long
   text, so no separate file store is needed. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffDevelopmentPlan' AND COLUMN_NAME='InitialStaffSig')
    ALTER TABLE StaffDevelopmentPlan ADD InitialStaffSig NVARCHAR(MAX);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffDevelopmentPlan' AND COLUMN_NAME='InitialSupervisorSig')
    ALTER TABLE StaffDevelopmentPlan ADD InitialSupervisorSig NVARCHAR(MAX);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffDevelopmentPlan' AND COLUMN_NAME='MidYearStaffSig')
    ALTER TABLE StaffDevelopmentPlan ADD MidYearStaffSig NVARCHAR(MAX);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffDevelopmentPlan' AND COLUMN_NAME='MidYearSupervisorSig')
    ALTER TABLE StaffDevelopmentPlan ADD MidYearSupervisorSig NVARCHAR(MAX);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffDevelopmentPlan' AND COLUMN_NAME='YearEndStaffSig')
    ALTER TABLE StaffDevelopmentPlan ADD YearEndStaffSig NVARCHAR(MAX);
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='StaffDevelopmentPlan' AND COLUMN_NAME='YearEndSupervisorSig')
    ALTER TABLE StaffDevelopmentPlan ADD YearEndSupervisorSig NVARCHAR(MAX);
`;
}

const DEVPLAN_COLUMNS = [
    ['StaffId', 'staffId'], ['PlanDate', 'planDate'], ['ReviewDate', 'reviewDate'],
    ['PlanType', 'planType'], ['SchoolYear', 'schoolYear'],
    ['Location', 'location'], ['SupervisorName', 'supervisorName'],
    ['Strengths', 'strengths'], ['GrowthAreas', 'growthAreas'],
    ['FavoriteAspect', 'favoriteAspect'], ['Frustrations', 'frustrations'],
    ['InitialDate', 'initialDate'], ['InitialNotes', 'initialNotes'],
    ['InitialStaffSigned', 'initialStaffSigned'], ['InitialSupervisorSigned', 'initialSupervisorSigned'],
    ['InitialStaffSig', 'initialStaffSig'], ['InitialSupervisorSig', 'initialSupervisorSig'],
    ['MidYearDate', 'midYearDate'], ['MidYearNotes', 'midYearNotes'],
    ['MidYearStaffSigned', 'midYearStaffSigned'], ['MidYearSupervisorSigned', 'midYearSupervisorSigned'],
    ['MidYearStaffSig', 'midYearStaffSig'], ['MidYearSupervisorSig', 'midYearSupervisorSig'],
    ['YearEndDate', 'yearEndDate'], ['YearEndNotes', 'yearEndNotes'],
    ['YearEndStaffSigned', 'yearEndStaffSigned'], ['YearEndSupervisorSigned', 'yearEndSupervisorSigned'],
    ['YearEndStaffSig', 'yearEndStaffSig'], ['YearEndSupervisorSig', 'yearEndSupervisorSig'],
    ['NeedsAssessment', 'needsAssessment'],
    ['ProgramWillProvide', 'programWillProvide'], ['LongTermGoals', 'longTermGoals'],
    ['StaffSignedDate', 'staffSignedDate'], ['SupervisorSignedDate', 'supervisorSignedDate'],
    ['Status', 'status']
];
const DEVGOAL_COLUMNS = [
    ['PlanId', 'planId'], ['Goal', 'goal'],
    ['PdSupport', 'pdSupport'], ['Measurement', 'measurement'],
    ['MidYearReviewDate', 'midYearReviewDate'], ['MidYearComments', 'midYearComments'],
    ['YearEndComments', 'yearEndComments'],
    ['ActionSteps', 'actionSteps'],
    ['Timeline', 'timeline'], ['Resources', 'resources'], ['Evidence', 'evidence'],
    ['Status', 'status'], ['CompletedDate', 'completedDate'], ['SortOrder', 'sortOrder']
];

/* ── Document library ───────────────────────────────────────────────────────────
   The monitoring evidence already lives in a OneDrive-synced folder on this
   machine. It is INDEXED here, not copied: two years of files stay exactly where
   they are, so nothing can diverge between a store and the folder Megan and Clete
   already use. What this adds is a way to reach it without a Microsoft login, and
   a record of what is checked out.

   Folder names are deliberately NOT trusted. Across 2025 and 2026 the same item
   appears as "CB2" and "CB2.D - DCFS License and Evidence of Excelrate", and one
   folder is misspelled "afer" in SharePoint. Matching on the item number parsed
   out of the name makes every one of those equivalent, and keeps working when
   somebody renames a folder next year.

   The trailing "- M" / "- C" is the owner: Megan or Clete.                     */

/* Where the evidence lives.

   OneDrive syncs the library under the signed-in user's profile, and the server
   runs as a different account from any workstation, so a hardcoded path works on
   one machine and silently fails on the other. This searches the profiles for the
   synced library instead, and caches the answer.

   COFP_DOC_ROOT overrides it outright if the folder ever moves somewhere unusual. */
const DOC_ROOT_CANDIDATES = [];
let DOC_ROOT_CACHE = null;

function findDocRoot() {
    if (process.env.COFP_DOC_ROOT) return process.env.COFP_DOC_ROOT;
    if (DOC_ROOT_CACHE && fs.existsSync(DOC_ROOT_CACHE)) return DOC_ROOT_CACHE;
    DOC_ROOT_CANDIDATES.length = 0;
    const tails = [
        ['Children Of Promise', 'Children Of Promise - Documents', 'Operations'],
        ['OneDrive - Children Of Promise', 'Children Of Promise - Documents', 'Operations'],
        ['Children Of Promise - Documents', 'Operations'],
        ['OneDrive', 'Children Of Promise - Documents', 'Operations']
    ];
    /* Checked first: the library's own home on this server.

       OneDrive syncs per signed-in profile, which is why nothing was found here —
       the server runs as a service account with no OneDrive at all. Rather than
       run a sync client as a service, the library lives on the server and the
       server owns it. That is also the point of retiring SharePoint: one copy, in
       the place the application can actually read and write. */
    const SERVER_HOMES = [
        'C:\\app\\documents\\Operations',
        'C:\\CofP-Docs\\Operations',
        'D:\\CofP-Docs\\Operations'
    ];
    for (const p of SERVER_HOMES) {
        DOC_ROOT_CANDIDATES.push(p);
        if (fs.existsSync(p)) { DOC_ROOT_CACHE = p; return p; }
    }
    // Then a workstation's synced copy, which is where it lives before migration.
    const bases = [];
    try {
        fs.readdirSync('C:\\Users', { withFileTypes: true })
            .filter(d => d.isDirectory() && !/^(All Users|Default|Public|Default User)$/i.test(d.name))
            .forEach(d => bases.push(path.join('C:\\Users', d.name)));
    } catch (e) { /* fall through to the fixed candidates below */ }
    bases.push('C:\\', 'C:\\app');
    for (const b of bases) {
        for (const t of tails) {
            const p = path.join(b, ...t);
            DOC_ROOT_CANDIDATES.push(p);
            if (fs.existsSync(p)) { DOC_ROOT_CACHE = p; return p; }
        }
    }
    return null;
}

/* Pulls the PICC/PIQUET item number out of a folder name.
     "CB2.D - DCFS License and Evidence of Excelrate"  -> CB2.D
     "PI5.A-G Weighted Eligiblity Screen Form"         -> PI5.A-G
     "PI8.B Written CQIP - Completed afer Monitoring"  -> PI8.B
     "Child or Family Files - M"                       -> null (not an item) */
function docItemNumber(folderName) {
    /* The range part is tight on purpose: "A-B" and "A-G" never carry spaces.
       Allowing them made "CB2.D - DCFS License..." parse as CB2.D-D, swallowing
       the D of DCFS as a range end. A following letter must also not be part of a
       word, so "PI8.A written" stops at .A rather than reading into the text. */
    const m = String(folderName || '').match(/^\s*(CB|PI)\s*(\d+)(\.[A-Z](?:-[A-Z])?(?![A-Za-z]))?/);
    if (!m) return null;
    return m[1].toUpperCase() + m[2] + (m[3] || '').toUpperCase();
}

// Owner from the trailing marker. Absent on folders added since the convention.
function docOwner(folderName) {
    const m = String(folderName || '').match(/-\s*([MC])\s*$/);
    return m ? (m[1].toUpperCase() === 'M' ? 'Megan' : 'Clete') : '';
}

// Child and family files are per-child rather than per-item.
function isChildFileFolder(name) {
    return /child\s*or\s*family|family\s*files/i.test(String(name || ''));
}

/* The folder a child's own evidence belongs in, for a program and year.

   Returns { path } on success or { error } with something a person can act on.
   Finds the folder by the same rule the indexer uses rather than by an exact name,
   because the real folders are named inconsistently ("Child or Family Files",
   "Family Files 2026"). If the year folder is there but has no child folder, one is
   created: that is the difference between signing working on a fresh year and
   failing with a message nobody can interpret. The year folder itself is never
   created, because getting that name wrong would scatter evidence into a directory
   no other part of the system reads. */
function childFilesFolder(program, year) {
    const DOC_ROOT = findDocRoot();
    if (!DOC_ROOT) return { error: 'The document library is not reachable from the server.' };
    const programFolder = program === 'PFA' ? 'Preschool for All' : 'Birth to Three';
    /* Last four digits, not the first. A school year passed in as "2025-2026" names the 2026
       visit — the visit happens in the second half of the year — and slicing from the front
       picked 2025, which is a different visit folder or none at all. */
    const yDigits = String(year || '').replace(/[^0-9]/g, '');
    const y = (yDigits.length > 4 ? yDigits.slice(-4) : yDigits) || String(new Date().getFullYear());
    const yearFolder = program === 'PFA' ? 'PFA Monitoring Visit ' + y : y + ' PI Monitoring Visit';
    const base = path.join(DOC_ROOT, programFolder, yearFolder);
    if (!fs.existsSync(base)) {
        return { error: 'No folder "' + programFolder + '/' + yearFolder + '" in the library yet.' };
    }
    let found = null;
    try {
        found = fs.readdirSync(base, { withFileTypes: true })
            .filter(d => d.isDirectory() && isChildFileFolder(d.name))
            .map(d => path.join(base, d.name))[0] || null;
    } catch (e) { /* fall through to creating one */ }
    if (found) return { path: found };
    const made = path.join(base, 'Child or Family Files');
    try {
        fs.mkdirSync(made);
        console.log('[DOC] created ' + path.relative(DOC_ROOT, made));
        return { path: made };
    } catch (e) {
        return { error: 'Could not create a child files folder: ' + e.message };
    }
}

/* The one permanent folder that belongs to a single child, program-independent and
   present from the day they are enrolled.

   WHY THIS EXISTS, separate from childFilesFolder above: that one files evidence into
   a monitoring-VISIT folder ("Birth to Three/2027 PI Monitoring Visit/Child or Family
   Files"), which only exists in a year the office has set up, and refuses to guess the
   year-folder name. So a plain permission slip could not be filed for a child until a
   monitoring visit for that year had been created — the error the office actually hit.
   A permission slip, a weighted-eligibility form and every other per-child document
   belong to the CHILD, not to a visit, so they live here instead: one stable folder
   per child under "Child Files", made when the child is enrolled and never dependent
   on a visit being set up.

   Named "<Last, First> - <Id>" so a person browsing the library reads the name, while
   the trailing Id keeps two children of the same name apart and survives a rename.
   Keyed on the Id: the folder is FOUND by its "- <Id>" suffix before a new one is made,
   so renaming a child (or a typo fixed later) never orphans their existing documents.

   Returns { path, rel } on success or { error } a person can act on. Creates the
   folder if missing — unlike the visit folder, creating this is always correct. */
function childFolder(studentId) {
    const id = parseInt(studentId);
    if (!id) return { error: 'A valid child id is required.' };
    const DOC_ROOT = findDocRoot();
    if (!DOC_ROOT) return { error: 'The document library is not reachable from the server.' };

    // Authoritative name from the enrollment row, not the request, so the folder is
    // named consistently however the child is reached.
    const who = runSQLRows(
        `SELECT ISNULL(Last_Name,'') AS Last_Name, ISNULL(First_Name,'') AS First_Name
         FROM rptMasterEnrollment WHERE Id=${id}`);
    if (!who.ok) return { error: who.error };
    if (!who.rows.length) return { error: 'Child record not found.' };
    const c = who.rows[0];
    const safe = s => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
    const label = (safe(c.Last_Name) + ', ' + safe(c.First_Name)).replace(/^, |, $/g, '').trim()
        || ('Student ' + id);
    const folderName = label + ' - ' + id;

    const base = path.join(DOC_ROOT, CHILD_FILES_ROOT_FOLDER);
    try {
        if (!fs.existsSync(base)) fs.mkdirSync(base, { recursive: true });
    } catch (e) {
        return { error: 'Could not create the "' + CHILD_FILES_ROOT_FOLDER + '" folder: ' + e.message };
    }

    // Find an existing folder for this child by its "- <Id>" suffix before making one,
    // so a rename never leaves their documents behind in the old-named folder.
    let dir = null;
    try {
        const suffix = ' - ' + id;
        const match = fs.readdirSync(base, { withFileTypes: true })
            .filter(d => d.isDirectory() && d.name.endsWith(suffix))
            .map(d => path.join(base, d.name))[0];
        if (match) dir = match;
    } catch (e) { /* fall through to creating one */ }

    if (!dir) {
        dir = path.join(base, folderName);
        try {
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir);
                console.log('[DOC] created child folder ' + path.relative(DOC_ROOT, dir));
            }
        } catch (e) {
            return { error: 'Could not create the child folder: ' + e.message };
        }
    }
    return { path: dir, rel: path.relative(DOC_ROOT, dir).replace(/\\/g, '/') };
}

/* A named subfolder inside a child's folder. Each child's documents are split into two:
     "Teacher"        — the classroom-owned forms (permission slip, parent interview,
                        screenings, report cards) — the My Classroom set.
     "Administrative" — everything else required for every child: the child-file
                        checklist documents (birth cert, physical, vision, hearing,
                        emergency/release, proof of income, behaviour/transition plans)
                        and the weighted eligibility form.
   Both apply to EVERY enrolled child regardless of program; ISBE only monitors the
   PI/PFA subset. Resolves the child folder first (creating it if needed), then the
   subfolder. Returns { path, rel } or { error }. */
const CHILD_SUBFOLDERS = ['Teacher', 'Administrative'];
function childSubFolder(studentId, sub) {
    const which = CHILD_SUBFOLDERS.indexOf(sub) !== -1 ? sub : 'Administrative';
    const base = childFolder(studentId);
    if (base.error) return base;
    const dir = path.join(base.path, which);
    try {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
            console.log('[DOC] created child subfolder ' + path.relative(findDocRoot() || '', dir));
        }
    } catch (e) {
        return { error: 'Could not create the "' + which + '" folder: ' + e.message };
    }
    return { path: dir, rel: path.relative(findDocRoot() || '', dir).replace(/\\/g, '/') };
}

/* A centre-level folder for Food Program (CACFP) documents — the annual training
   sheets staff sign live here. Sits beside "Staff" and "Child Files" directly under
   the library root: a Food Program document belongs to the programme, not to any one
   child. Created on first use, like childFolder(). Returns { path, rel } or { error }. */
const FOOD_PROGRAM_ROOT_FOLDER = 'Food Program';
function foodProgramFolder() {
    const DOC_ROOT = findDocRoot();
    if (!DOC_ROOT) return { error: 'The document library is not reachable from the server.' };
    const dir = path.join(DOC_ROOT, FOOD_PROGRAM_ROOT_FOLDER);
    try {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
            console.log('[DOC] created ' + path.relative(DOC_ROOT, dir));
        }
    } catch (e) {
        return { error: 'Could not create the "' + FOOD_PROGRAM_ROOT_FOLDER + '" folder: ' + e.message };
    }
    return { path: dir, rel: path.relative(DOC_ROOT, dir).replace(/\\/g, '/') };
}

/* The full CACFP annual-training manual, as printable blocks for the filed PDF, so the
   saved document is the WHOLE training material (all mandatory topics) followed by the
   signature sheet — not just a summary. One source of truth, kept in step with the
   on-screen handout (Handouts/CACFP-Annual-Training.html). Each block is a heading plus
   wrapped paragraph text (the PDF writer has no tables, so the meal-pattern amounts are
   written out in lines). Summarised from the ISBE Administrative Handbook for CACFP
   Centers, chapters 4, 6, 7 and 8. */
const CACFP_TRAINING_MANUAL = [
    { heading: '1. Meal Pattern Requirements', text:
        'CACFP reimburses meals that meet the pattern for the child\u2019s age group \u2014 not individual foods. '
        + 'A meal is reimbursable only when it contains every required component in at least the minimum amount; '
        + 'extra foods are fine.\n'
        + 'Child meal pattern, ages 1\u20132 / 3\u20135 / 6\u201312:\n'
        + 'Breakfast \u2014 fluid milk 4 / 6 / 8 fl oz; vegetables or fruits \u00bc / \u00bd / \u00bd cup; grains \u00bd / \u00bd / 1 oz eq.\n'
        + 'Lunch & supper \u2014 fluid milk 4 / 6 / 8 fl oz; meat/meat alternate 1 / 1\u00bd / 2 oz eq; vegetables \u215b / \u00bc / \u00bd cup; '
        + 'fruits \u215b / \u00bc / \u00bc cup; grains \u00bd / \u00bd / 1 oz eq.\n'
        + 'Snack (any 2 of 5) \u2014 fluid milk 4 / 4 / 8 fl oz; meat/meat alternate \u00bd / \u00bd / 1 oz eq; vegetables \u00bd / \u00bd / \u00be cup; '
        + 'fruits \u00bd / \u00bd / \u00be cup; grains \u00bd / \u00bd / 1 oz eq.\n'
        + 'Key rules: milk is unflavored whole for age 1; unflavored whole/reduced-fat/low-fat/fat-free for ages 2\u20135; '
        + 'those plus flavored for age 6+; breastmilk substitutes for milk at any age. A whole grain-rich item must be '
        + 'served and marked on the menu at least once a day. Juice only once per day, 100% pasteurized. No grain-based '
        + 'desserts. Breakfast cereal no more than 6 g added sugar per dry oz; yogurt no more than 12 g per 6 oz. Snack '
        + 'needs 2 of 5 components and only one may be a beverage. For combination/processed foods keep a CN label, '
        + 'product formulation statement, or standardized recipe on file.' },
    { heading: '2. Infant Meal Pattern', text:
        'Offer all infant components appropriate to the infant\u2019s age, in two ranges: birth\u20135 months and 6\u201311 '
        + 'months. Breastmilk or iron-fortified formula is the base at every feeding; breastmilk is recommended through '
        + '11 months, and a mother nursing on site is a creditable, reimbursable meal. Formula and dry infant cereal must '
        + 'be iron-fortified. At 6\u201311 months, solid components (cereal, meat/alternate, vegetable/fruit) are added '
        + '\u201cwhen developmentally ready\u201d \u2014 once the infant regularly eats solids, all required components must be '
        + 'offered. Readiness, not just age, decides what and how to feed. No fruit or vegetable juice for infants. Keep '
        + 'a signed Infant Formula/Food Waiver Notification on file for every infant.' },
    { heading: '3. Taking & Recording Meal Counts', text:
        'The meal count is the daily record of which enrolled children ate which meals \u2014 it is what the claim is built '
        + 'from, so it must be right. Record the count while the children are eating (point of service), not from memory. '
        + 'Use the Meal Participation Record (ISBE Form 68-75D, or 68-75 for a pre-dated month), children listed by class '
        + 'alphabetically, first and last name. Take a count for every meal service claimed. Post current, dated menus for '
        + 'all age groups where parents can see them, showing the required components, the whole grain-rich item, and the '
        + 'type/fat content of milk. Record any substitution when it happens. The chain must match: menu \u2192 what was '
        + 'served \u2192 the count taken at the table \u2192 the numbers on the monthly claim.' },
    { heading: '4. Submitting the Monthly Claim', text:
        'Claims are filed online in WINS via IWAS, in two steps: submit the site claim first, then the sponsor claim. '
        + 'Enter daily meal counts by eligibility category (free, reduced, paid), backed by the meal participation records. '
        + 'Claims are due by the 10th of the following month. The hard federal deadline is 60 days after the last day of the '
        + 'claim month for original claims and upward revisions; after that a claim goes to \u201cwaiting for approval\u201d and a '
        + 'one-time-in-three-years exception may be granted, or it may be denied. Downward revisions can be filed any time.' },
    { heading: '5. How CACFP Reimburses for Meals', text:
        'Reimbursement depends on the eligibility of the enrolled children (free / reduced / paid), the type of meal '
        + '(breakfast, lunch, snack, supper), and the program. You may claim at most two meals and one snack, OR two '
        + 'snacks and one meal, per child per day; a second helping of the same meal is not reimbursable. You cannot claim '
        + 'a meal under CACFP that is already claimed under the School Breakfast Program, NSLP, or SFSP. Rates are set by '
        + 'the federal government and change every July 1. CACFP money is a nonprofit food service account: restricted to '
        + 'allowable food-service costs, with any surplus going back into the food service.' },
    { heading: '6. Recordkeeping', text:
        'Keep all CACFP records for three years plus the current program year (longer if a review or audit finding is open). '
        + 'Enrollment & eligibility: the master list of eligible children, daily attendance, Household Eligibility '
        + 'Applications (or direct certification), and a current CACFP Annual Enrollment Form for every child \u2014 meals for '
        + 'a child with no current enrollment form on file cannot be claimed. Meal service: daily meal participation '
        + 'records, the Total Meal Recap (Form 67-22), menus for all age groups for the whole month, and CN labels / '
        + 'product formulation statements / standardized recipes as needed. Expenditures: itemized food and non-food '
        + 'receipts, proof of payment, the Cash Disbursement Journal (67-24), Personnel Activity Reports (67-54), and the '
        + 'Monthly Profit or Loss Summary (67-93). Training: Form 67-25 with dates, topics, and attendee signatures. Labor '
        + 'is tracked daily on Personnel Activity Reports, split administrative vs. operational \u2014 not on the Cash '
        + 'Disbursement Journal.' },
    { heading: '7. Civil Rights Requirements', text:
        'As a USDA-funded program we must not discriminate on the basis of race, color, national origin, sex, age, or '
        + 'disability. The annual civil rights training covers: collection and use of data; effective public notification '
        + 'systems; complaint procedures; compliance review techniques and resolution of noncompliance; reasonable '
        + 'accommodation for persons with disabilities; language assistance; and conflict resolution and customer service. '
        + 'At the center we: collect ethnic and racial data on participants every year (Section 5 of the Annual Enrollment '
        + 'Form, self-identification preferred); display the USDA \u201cAnd Justice for All\u201d poster; provide/post the '
        + 'Building for the Future brochure and the WIC flyer; put the nondiscrimination statement and complaint procedure '
        + 'on public materials that mention USDA programs; and make disability meal modifications on a signed statement '
        + 'from a licensed healthcare professional, working with families on non-medical substitutions within the meal '
        + 'pattern.' }
];

/* One row per filed CACFP annual-training session, so the Food Program page can list
   and reopen them. Signatures holds a JSON array of { role, name, relPath } — each
   signature image is a JPEG under Food Program/Signatures, and the handout re-renders
   the pretty page from this row (date, instructor, attendee names) plus those images.
   A session can be reopened by id and re-saved to finish signing (prior signatures are
   kept), so a row is updated in place rather than always appended. */
function cacfpTrainingEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='CacfpTraining')
    CREATE TABLE CacfpTraining (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        TrainingDate DATE,
        Instructor NVARCHAR(200),
        Attendees NVARCHAR(MAX),
        AttendeeCount INT DEFAULT 0,
        FileName NVARCHAR(300),
        RelPath NVARCHAR(500),
        Signatures NVARCHAR(MAX),
        CreatedAt DATETIME DEFAULT GETDATE()
    );
IF COL_LENGTH('CacfpTraining','Signatures') IS NULL ALTER TABLE CacfpTraining ADD Signatures NVARCHAR(MAX);
`;
}

/* The weighted-eligibility criteria, server side, kept in step with the client copy
   in pi-forms.js (WEIGHTED_CRITERIA) and the public form's scoring. Only what the
   seeded starter document needs: the printed label, the points, and how to read a
   Yes / No / blank answer from the intake record — with a fallback to the enrollment
   row for a child who has no pre-enrollment record.

   Blank is deliberate and is NOT "No": "we never recorded it" and "the family said no"
   are different answers, and only one is safe to pre-print on a compliance form. Staff
   settle the blanks and sign the finished form; this file is only the starting point. */
function seededYesNoOrBlank(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (s === 'yes' || s === 'y' || s === 'true' || s === '1') return 'Yes';
    if (s === 'no' || s === 'n' || s === 'false' || s === '0') return 'No';
    return '';
}
/* Cities that are official child-care deserts we prioritise. Matched case- and
   whitespace-insensitively against the family's free-text city. Keep in step with the
   client copy in External/preenrollment.html (CHILD_DESERT_CITIES). */
const CHILD_DESERT_CITIES = ['belleville', 'dupo', 'cahokia heights'];
function isChildDesertCity(city) {
    return CHILD_DESERT_CITIES.indexOf(String(city || '').trim().toLowerCase()) !== -1;
}

/* CCAP income eligibility from the in-force CCAP table (225% FPL by household size).
   Same numbers the reports and the client use, so the waiting-list score, the weighted
   eligibility form and the CCAP report all agree. Blank/zero income or size → not
   eligible (we cannot claim it without the figures). */
function isCcapEligibleByIncome(income, householdSize) {
    const inc = parseInt(income, 10);
    const size = parseInt(householdSize, 10);
    if (!inc || !size || inc <= 0 || size <= 0) return false;
    const table = ccapTable();
    const idx = Math.max(1, Math.min(size, 8)) - 1;
    return inc <= table[idx];
}

/* THE weighted-eligibility scoring — one authoritative definition shared by the seeded
   form (below) and kept in exact step with the public form's calcScore
   (External/preenrollment.html) and the waiting-list Score it stores. Each entry:
     label   printed on the form
     picc    the PICC citation, where one applies
     points  weight added to the total when the answer is Yes
     from    reads intake (i) with an enrollment (e) fallback, returns 'Yes'/'No'/''
   A criterion is "Yes" and scores its points when from() resolves to Yes; blank means
   "not recorded" and scores nothing (and, on the backfill only, prints as No).

   Point values MUST match calcScore: homeless/foster 50, single-parent 3, everything
   else 5. Public benefits score 5 PER benefit (so they are expanded into one criterion
   per benefit below), CCAP-by-income 5, child-desert city 5, prior early learning 5
   when the child has NOT had it. */
const BENEFIT_TYPES = ['WIC', 'Medicaid', 'SNAP', 'TANF'];
function hasBenefit(str, name) {
    return new RegExp('\\b' + name + '\\b', 'i').test(String(str || ''));
}

/* ── The Parent Interview as a third source ──
   Children enrolled before the online pre-enrollment form have no intake, so most
   criteria were blank and scored 0. Their Parent Interview (ParentInterviews.FormData)
   often asks the same thing. It is used ONLY where its question is the same question,
   and a Yes from any source wins (the interview is the later, staff-taken answer).
   Questions that are only roughly similar are deliberately NOT mapped: "diagnosed
   disability" is not "has an IEP", "stress, trauma or violence" is not "abuse or DV
   history", "chronic illness, mental illness or disability" is not "mental illness",
   and "legal guardian" is not foster care. Those stay for staff to answer.
   v = the interview fields below (keys as in pi-interview-schema.js), or {}. */
const PI_INTERVIEW_SCORE_KEYS = ['livingSituation', 'childLivesWith', 'householdStructure',
    'parent1Translator', 'parent2Translator', 'parent1Language', 'parent2Language',
    'immigrated', 'incarcerated', 'activeMilitary', 'dcfs', 'drugAlcohol', 'familyDeath',
    'income', 'householdSize'];
// SELECT list reading those keys out of FormData (alias pi), prefixed v_. ISJSON guards
// a malformed blob, which would otherwise fail the whole query.
function piInterviewScoreCols() {
    const j = k => `ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.${k}') END,'') AS v_${k}`;
    return PI_INTERVIEW_SCORE_KEYS.map(j).join(',')
        + `,ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_QUERY(pi.FormData,'$.publicPrograms') END,'') AS v_publicPrograms`
        + `,ISNULL(pi.TranslatorNeeded,'') AS v_TranslatorNeeded,ISNULL(pi.PreferredLanguage,'') AS v_PreferredLanguage`;
}
// The best interview for a child: a populated electronic one first, then the newest.
const PI_INTERVIEW_ORDER = `CASE WHEN NULLIF(pi.FormData,'') IS NOT NULL THEN 0 ELSE 1 END, ISNULL(pi.UpdatedAt,pi.CreatedAt) DESC, pi.Id DESC`;
function interviewFromRow(row) {
    const v = {};
    if (!row) return v;
    PI_INTERVIEW_SCORE_KEYS.concat(['TranslatorNeeded', 'PreferredLanguage']).forEach(k => { v[k] = String(row['v_' + k] || ''); });
    let progs = [];
    try { progs = JSON.parse(row.v_publicPrograms || '[]'); } catch (e) { progs = []; }
    v.publicPrograms = Array.isArray(progs) ? progs.join(', ') : '';
    return v;
}
// Yes if any source says Yes; otherwise the first definite answer; otherwise blank.
function anyYes() {
    const vals = Array.prototype.map.call(arguments, seededYesNoOrBlank);
    if (vals.includes('Yes')) return 'Yes';
    return vals.find(x => x) || '';
}
const digits = s => String(s == null ? '' : s).replace(/[^0-9]/g, '');
// "English" -> No, another language -> Yes, mixed or blank -> unknown.
function nonEnglishFrom(lang) {
    const s = String(lang || '').trim();
    if (!s) return '';
    if (/^english\.?$/i.test(s)) return 'No';
    return /english/i.test(s) ? '' : 'Yes';
}
const HOMELESS_CODES = ['shares', 'motel', 'emergency', 'notDesigned', 'car', 'unaccompanied'];
const SEEDED_WEIGHTED_CRITERIA = [
    // `group` tags cluster the criteria into labeled sections on the generated PDF so
    // the document reads as a few scannable groups rather than one long list.
    { group: 'auto', label: 'Experiencing homelessness', picc: 'PI5.D', points: 50, from: (i, e, v) => anyYes(i.Homeless, HOMELESS_CODES.includes((v || {}).livingSituation) ? 'Yes' : ((v || {}).livingSituation === 'stable' ? 'No' : '')) },
    { group: 'auto', label: 'Youth in Care (foster) or adopted', picc: 'PI5.E', points: 50, from: (i, e, v) => anyYes(i.FosterAdopted, String(e.Category || '') === 'Foster' ? 'Yes' : '', (v || {}).livingSituation === 'awaitingFoster' ? 'Yes' : '') },
    { group: 'dev', label: 'Enrolled in Early Intervention with an identified delay', picc: 'PI5.B', points: 5, from: (i) => i.EarlyIntervention },
    { group: 'dev', label: 'Has an IEP', picc: 'PI5.B', points: 5, from: (i, e) => i.IEP || e.IEP },
    { group: 'dev', label: 'Screening indicated a delay but no current Early Intervention referral', picc: 'PI5.C', points: 5, from: (i) => i.ScreeningDelayNoEi },
    { group: 'dev', label: 'Low birth weight or failure to thrive', points: 5, from: (i) => i.LowBirthWeight },
    { group: 'income', label: 'Family income at or below 50% of the federal poverty level', picc: 'PI5.F', points: 5, from: (i) => i.IncomeBelow50Fpl },
    { group: 'income', label: 'Family income eligible for CCAP (225% FPL)', points: 5, from: (i, e, v) => (isCcapEligibleByIncome(digits(i.HouseholdIncome || e.HouseholdIncome || (v || {}).income), digits(i.HouseholdSize || e.HouseholdSize || (v || {}).householdSize)) ? 'Yes' : 'No') },
    { group: 'income', label: 'Receiving WIC', points: 5, from: (i, e, v) => (hasBenefit([i.PublicBenefits, e.PublicBenefits, (v || {}).publicPrograms].join(', '), 'WIC') ? 'Yes' : 'No') },
    { group: 'income', label: 'Receiving Medicaid', points: 5, from: (i, e, v) => (hasBenefit([i.PublicBenefits, e.PublicBenefits, (v || {}).publicPrograms].join(', '), 'Medicaid') ? 'Yes' : 'No') },
    { group: 'income', label: 'Receiving SNAP', points: 5, from: (i, e, v) => (hasBenefit([i.PublicBenefits, e.PublicBenefits, (v || {}).publicPrograms].join(', '), 'SNAP') ? 'Yes' : 'No') },
    { group: 'income', label: 'Receiving TANF', points: 5, from: (i, e, v) => (hasBenefit([i.PublicBenefits, e.PublicBenefits, (v || {}).publicPrograms].join(', '), 'TANF') ? 'Yes' : 'No') },
    { group: 'income', label: 'Receiving Brightpoint childcare subsidy', points: 5, from: (i) => i.BrightpointSubsidy },
    { group: 'lang', label: 'Parent or caregiver is an English language learner', picc: 'PI5.G', points: 5, from: (i, e, v) => anyYes(i.ParentEll, (v || {}).parent1Translator === 'Yes' || (v || {}).parent2Translator === 'Yes' || seededYesNoOrBlank((v || {}).TranslatorNeeded) === 'Yes' ? 'Yes' : '') },
    { group: 'lang', label: 'Primary language in the home is not English', points: 5, from: (i, e, v) => anyYes(i.NonEnglishHome, nonEnglishFrom(e.HomeLanguage || (v || {}).PreferredLanguage || (v || {}).parent1Language)) },
    { group: 'lang', label: 'Child or parent born outside the United States', points: 5, from: (i, e, v) => anyYes(i.BornOutsideUS, (v || {}).immigrated === 'Yes' ? 'Yes' : '') },
    { group: 'family', label: 'Single-parent household', points: 3, from: (i, e, v) => (String(i.LivingSituation || '') === 'Single Parent' || (v || {}).householdStructure === 'singleParent' ? 'Yes' : '') },
    { group: 'family', label: 'Teen parent', points: 5, from: (i, e, v) => anyYes(i.TeenParent, (v || {}).householdStructure === 'teenParent' ? 'Yes' : '') },
    { group: 'family', label: 'Parent without a high school diploma', points: 5, from: (i) => i.NoHSDiploma },
    { group: 'family', label: 'Parent incarcerated', points: 5, from: (i, e, v) => anyYes(i.ParentIncarcerated, (v || {}).incarcerated) },
    { group: 'family', label: 'Active military family', points: 5, from: (i, e, v) => anyYes(i.ActiveMilitary, e.Military, (v || {}).activeMilitary) },
    { group: 'family', label: 'Child cared for by someone other than a parent', points: 5, from: (i, e, v) => anyYes(i.CaregiverOther, ['foster', 'other'].includes((v || {}).childLivesWith) ? 'Yes' : ((v || {}).childLivesWith === 'parents' ? 'No' : '')) },
    /* Scores unless we have been told the child HAS been in a formal early-learning
       program before. This is the one criterion where a blank is not "unknown": a child
       arriving here has not previously been in a program unless someone says otherwise,
       and nearly every child enrolled before the online intake existed has no answer
       recorded — so reading blank as unknown denied the points to exactly the children
       most likely to deserve them. Directors' call, Nov 2026; untick it on the form for
       a child who transferred in from another program. */
    { group: 'family', label: 'No prior formal early-learning program', points: 5, from: (i) => (seededYesNoOrBlank(i.PriorEarlyLearning) === 'Yes' ? 'No' : 'Yes') },
    { group: 'family', label: 'Lives in a child-care desert (Belleville, Dupo, Cahokia Heights)', points: 5, from: (i, e) => (isChildDesertCity(i.City || e.City_Town) ? 'Yes' : 'No') },
    { group: 'trauma', label: 'Abuse or domestic violence history', points: 5, from: (i) => i.AbuseHistory },
    { group: 'trauma', label: 'Mental illness in the home', points: 5, from: (i) => i.MentalIllness },
    { group: 'trauma', label: 'DCFS involvement', points: 5, from: (i, e, v) => anyYes(i.DcfsInvolvement, (v || {}).dcfs) },
    { group: 'trauma', label: 'Substance abuse in the home', points: 5, from: (i, e, v) => anyYes(i.SubstanceAbuse, (v || {}).drugAlcohol) },
    { group: 'trauma', label: 'Death in the immediate family', points: 5, from: (i, e, v) => anyYes(i.FamilyDeath, (v || {}).familyDeath) }
];

/* Section headings for the grouped criteria, in the order they print. Any criterion
   whose group is missing here falls into a final "Other factors" catch-all, so adding
   a criterion without a group can never silently drop it from the document. */
const WEIGHTED_CRITERIA_GROUPS = [
    ['auto', 'Automatic eligibility (50 points each)'],
    ['dev', 'Developmental & health'],
    ['income', 'Income & public benefits'],
    ['lang', 'Language & country of origin'],
    ['family', 'Family & household'],
    ['trauma', 'Adverse experiences in the home'],
    ['other', 'Other factors']
];

/* The total weighted points for a child, summing the points of every criterion whose
   answer resolves to Yes. This is the same value the waiting list ranks by. */
/* The waiting-list RANK (PreEnrollment.Score) is the application alone: it is set when the
   family applies, before any Parent Interview exists, and nothing here changes it. A weighted
   form built or rebuilt for an ENROLLED child reads the application first, then the enrollment
   row, then the Parent Interview if one has been done, so a child's form is updated from their
   interview when they have one (decided Dec 2026). */
function scoreWeightedTotal(intake, enroll, interview) {
    return SEEDED_WEIGHTED_CRITERIA.reduce((sum, c) => {
        let ans = '';
        try { ans = seededYesNoOrBlank(c.from(intake || {}, enroll || {}, interview || {})); } catch (e) { ans = ''; }
        return sum + (ans === 'Yes' ? (c.points || 0) : 0);
    }, 0);
}

/* Reads a child's enrollment row and any linked pre-enrollment intake, and returns
   the two records the seeded weighted-eligibility form is built from. The intake is
   found by the stored PreEnrollmentId first, then by an exact name + DOB match for a
   child enrolled before that link existed — the same rule /api/student-intake uses.
   Returns { enroll, intake } where intake is {} when none is found. */
function childRecordsForSeed(studentId) {
    const id = parseInt(studentId);
    const e = runSQLRows(
        `SELECT ISNULL(First_Name,'') AS First_Name, ISNULL(Last_Name,'') AS Last_Name,
                ISNULL(Birth_date,'') AS Birth_date, ISNULL(Start_Date,'') AS Start_Date,
                ISNULL(PFA_PI_na,'') AS PFA_PI_na, ISNULL(Category,'') AS Category,
                ISNULL(IEP,'') AS IEP, ISNULL(Military,'') AS Military,
                ISNULL(HouseholdIncome,'') AS HouseholdIncome, ISNULL(CAST(HouseholdSize AS NVARCHAR),'') AS HouseholdSize,
                ISNULL(PublicBenefits,'') AS PublicBenefits, ISNULL(City_Town,'') AS City_Town, ISNULL(PreEnrollmentId,0) AS PreEnrollmentId,
                ISNULL(HomeLanguage,'') AS HomeLanguage
         FROM rptMasterEnrollment WHERE Id=${id}`);
    if (!e.ok || !e.rows.length) return { error: e.error || 'Child record not found.' };
    const enroll = e.rows[0];

    const cols = `ISNULL(p.Homeless,'') AS Homeless,ISNULL(p.FosterAdopted,'') AS FosterAdopted,ISNULL(p.IEP,'') AS IEP,`
        + `ISNULL(p.EarlyIntervention,'') AS EarlyIntervention,ISNULL(p.AbuseHistory,'') AS AbuseHistory,ISNULL(p.MentalIllness,'') AS MentalIllness,`
        + `ISNULL(p.DcfsInvolvement,'') AS DcfsInvolvement,ISNULL(p.SubstanceAbuse,'') AS SubstanceAbuse,ISNULL(p.CaregiverOther,'') AS CaregiverOther,`
        + `ISNULL(p.FamilyDeath,'') AS FamilyDeath,ISNULL(p.LowBirthWeight,'') AS LowBirthWeight,ISNULL(p.ParentIncarcerated,'') AS ParentIncarcerated,`
        + `ISNULL(p.TeenParent,'') AS TeenParent,ISNULL(p.NoHSDiploma,'') AS NoHSDiploma,ISNULL(p.BornOutsideUS,'') AS BornOutsideUS,`
        + `ISNULL(p.NonEnglishHome,'') AS NonEnglishHome,ISNULL(p.ActiveMilitary,'') AS ActiveMilitary,ISNULL(p.LivingSituation,'') AS LivingSituation,`
        + `ISNULL(p.HouseholdIncome,'') AS HouseholdIncome,ISNULL(CAST(p.HouseholdSize AS NVARCHAR),'') AS HouseholdSize,ISNULL(p.PublicBenefits,'') AS PublicBenefits,`
        + `ISNULL(p.City,'') AS City,ISNULL(p.BrightpointSubsidy,'') AS BrightpointSubsidy,ISNULL(p.PriorEarlyLearning,'') AS PriorEarlyLearning,`
        + `ISNULL(p.ScreeningDelayNoEi,'') AS ScreeningDelayNoEi,ISNULL(p.ParentEll,'') AS ParentEll,ISNULL(p.IncomeBelow50Fpl,'') AS IncomeBelow50Fpl`;
    /* Match the intake three ways, best first, taking the FIRST that hits:
         1. the stored PreEnrollmentId link (authoritative);
         2. exact name + DOB (a child enrolled before the link existed);
         3. exact name only, newest submission — covers a DOB typo or format mismatch,
            which was making most backfilled children match nothing and print all "No".
       Each is ordered newest-first and TOP 1, and the whole thing is TOP 1 again so
       only the best available match is used. Name comparison is case- and
       whitespace-folded. */
    const nameMatch = `LOWER(LTRIM(RTRIM(p.ChildName)))=LOWER(LTRIM(RTRIM(e.First_Name+' '+e.Last_Name)))`;
    const iq = runSQLRows(
        `SELECT TOP 1 * FROM (
            SELECT TOP 1 1 AS pri, ${cols} FROM rptMasterEnrollment e INNER JOIN PreEnrollment p ON p.Id = e.PreEnrollmentId WHERE e.Id=${id} ORDER BY p.Id DESC
            UNION ALL
            SELECT TOP 1 2 AS pri, ${cols} FROM rptMasterEnrollment e INNER JOIN PreEnrollment p
                ON ${nameMatch} AND TRY_CONVERT(date,p.ChildBirthDate)=TRY_CONVERT(date,e.Birth_date)
                WHERE e.Id=${id} ORDER BY p.Id DESC
            UNION ALL
            SELECT TOP 1 3 AS pri, ${cols} FROM rptMasterEnrollment e INNER JOIN PreEnrollment p
                ON ${nameMatch}
                WHERE e.Id=${id} ORDER BY p.Id DESC
        ) matches ORDER BY pri`);
    const intake = (iq.ok && iq.rows.length) ? Object.assign({}, iq.rows[0]) : {};
    // Risk answers staff have confirmed on the family record replace the application's.
    /* The family record's risk answers do not replace the application's (Dec 2026): the
       weighted form reads the pre-enrollment application, then the enrollment row, then the
       Parent Interview, and nothing is laid over the intake here. */
    const vq = runSQLRows(
        `SELECT TOP 1 ${piInterviewScoreCols()} FROM ParentInterviews pi WHERE pi.StudentId=${id} ORDER BY ${PI_INTERVIEW_ORDER}`,
        parentInterviewEnsureSQL() + 'GO\n');
    const interview = (vq.ok && vq.rows.length) ? interviewFromRow(vq.rows[0]) : {};
    return { enroll, intake, interview };
}

/* ── The family's answers as our records already hold them ──────────────────────────
   The family record's risk answers (ChildRiskFactors) are first filled from exactly the
   sources the Weighted Eligibility form and score use: the pre-enrollment application,
   then the enrollment row, then the Parent Interview. So a child enrolled before the
   online application still gets the answers the interview gave. One criterion per
   answer column; read through the SAME from() rules, so the family record and the filed
   form can never disagree about what our records say. A blank stays blank ("not
   recorded" is not "No"); only the form's own printing turns blanks into No. */
const RISK_COL_CRITERION = {
    Homeless: 'Experiencing homelessness', FosterAdopted: 'Youth in Care (foster) or adopted',
    EarlyIntervention: 'Enrolled in Early Intervention with an identified delay', IEP: 'Has an IEP',
    ScreeningDelayNoEi: 'Screening indicated a delay but no current Early Intervention referral',
    LowBirthWeight: 'Low birth weight or failure to thrive', IncomeBelow50Fpl: 'Family income at or below 50% of the federal poverty level',
    BrightpointSubsidy: 'Receiving Brightpoint childcare subsidy', ParentEll: 'Parent or caregiver is an English language learner',
    NonEnglishHome: 'Primary language in the home is not English', BornOutsideUS: 'Child or parent born outside the United States',
    TeenParent: 'Teen parent', NoHSDiploma: 'Parent without a high school diploma', ParentIncarcerated: 'Parent incarcerated',
    ActiveMilitary: 'Active military family', CaregiverOther: 'Child cared for by someone other than a parent',
    AbuseHistory: 'Abuse or domestic violence history', MentalIllness: 'Mental illness in the home',
    DcfsInvolvement: 'DCFS involvement', SubstanceAbuse: 'Substance abuse in the home', FamilyDeath: 'Death in the immediate family'
};
Object.keys(RISK_COL_CRITERION).forEach(col => {
    if (!SEEDED_WEIGHTED_CRITERIA.some(c => c.label === RISK_COL_CRITERION[col])) {
        console.error('[FAMILY] no weighted criterion labelled "' + RISK_COL_CRITERION[col] + '" for ' + col + '; that answer will not prefill');
    }
});
function riskAnswersFromRecords(intake, enroll, interview) {
    const i = intake || {}, e = enroll || {}, v = interview || {};
    const out = {};
    Object.keys(RISK_COL_CRITERION).forEach(col => {
        const c = SEEDED_WEIGHTED_CRITERIA.find(x => x.label === RISK_COL_CRITERION[col]);
        let a = '';
        if (c) { try { a = seededYesNoOrBlank(c.from(i, e, v)); } catch (err) { a = ''; } }
        out[col] = a;
    });
    // Two columns are not plain Yes/No criteria.
    const ls = String(i.LivingSituation || '').trim().toLowerCase();
    out.LivingSituation = (ls.indexOf('single') === 0 || v.householdStructure === 'singleParent') ? 'Single Parent'
        : (ls.indexOf('both') === 0 || v.householdStructure === 'bothParents') ? 'Both Parents' : '';
    out.PriorEarlyLearning = seededYesNoOrBlank(i.PriorEarlyLearning);   // the criterion is inverted; the answer is not
    return out;
}

/* The application, enrollment and interview fields the weighted score reads, for many
   children at once (one query per 40 children, so the payload stays well inside one
   read). Returns { ok, map: { id: { intake, enroll, interview, applicationId } } }. */
const WEIGHTED_ICOLS = ['Homeless', 'FosterAdopted', 'IEP', 'EarlyIntervention', 'AbuseHistory', 'MentalIllness',
    'DcfsInvolvement', 'SubstanceAbuse', 'CaregiverOther', 'FamilyDeath', 'LowBirthWeight', 'ParentIncarcerated',
    'TeenParent', 'NoHSDiploma', 'BornOutsideUS', 'NonEnglishHome', 'ActiveMilitary', 'LivingSituation',
    'HouseholdIncome', 'HouseholdSize', 'PublicBenefits', 'City', 'BrightpointSubsidy', 'PriorEarlyLearning',
    'ScreeningDelayNoEi', 'ParentEll', 'IncomeBelow50Fpl'];
function weightedSourceSql(whereSql) {
    const pcols = WEIGHTED_ICOLS.map(c => `ISNULL(CAST(p.${c} AS NVARCHAR(200)),'') AS i_${c}`).join(',');
    const nameMatch = `LOWER(LTRIM(RTRIM(p.ChildName)))=LOWER(LTRIM(RTRIM(e.First_Name+' '+e.Last_Name)))`;
    return `SELECT e.Id, ISNULL(e.Category,'') AS Category, ISNULL(e.IEP,'') AS IEP, ISNULL(e.Military,'') AS Military,
                    ISNULL(e.HouseholdIncome,'') AS HouseholdIncome, ISNULL(CAST(e.HouseholdSize AS NVARCHAR),'') AS HouseholdSize,
                    ISNULL(e.PublicBenefits,'') AS PublicBenefits, ISNULL(e.City_Town,'') AS City_Town,
                    ISNULL(e.HomeLanguage,'') AS HomeLanguage,
                    i.*, pv.*
             FROM rptMasterEnrollment e
             OUTER APPLY (
                 SELECT TOP 1 ${piInterviewScoreCols()} FROM ParentInterviews pi
                 WHERE pi.StudentId = e.Id ORDER BY ${PI_INTERVIEW_ORDER}
             ) pv
             OUTER APPLY (
                 SELECT TOP 1 m.* FROM (
                     SELECT 1 AS pri, p.Id AS PId, ${pcols} FROM PreEnrollment p WHERE p.Id = e.PreEnrollmentId
                     UNION ALL
                     SELECT 2 AS pri, p.Id AS PId, ${pcols} FROM PreEnrollment p
                         WHERE ${nameMatch} AND TRY_CONVERT(date,p.ChildBirthDate)=TRY_CONVERT(date,e.Birth_date)
                     UNION ALL
                     SELECT 3 AS pri, p.Id AS PId, ${pcols} FROM PreEnrollment p WHERE ${nameMatch}
                 ) m ORDER BY m.pri, m.PId DESC
             ) i
             WHERE ${whereSql}`;
}
function weightedSourcesFromRow(row) {
    const hasIntake = row.PId != null && String(row.PId).trim() !== '';
    const intake = {};
    if (hasIntake) WEIGHTED_ICOLS.forEach(c => { intake[c] = row['i_' + c]; });
    const enroll = { Category: row.Category, IEP: row.IEP, Military: row.Military, HouseholdIncome: row.HouseholdIncome,
        HouseholdSize: row.HouseholdSize, PublicBenefits: row.PublicBenefits, City_Town: row.City_Town, HomeLanguage: row.HomeLanguage };
    const interview = interviewFromRow(row);
    const hasInterview = PI_INTERVIEW_SCORE_KEYS.some(k => interview[k]) || !!interview.publicPrograms;
    return { intake, enroll, interview, hasIntake, hasInterview, applicationId: hasIntake ? parseInt(row.PId, 10) || 0 : 0 };
}
/* What the family record's risk answers would be, from our records, per child:
   { id: { answers: {col: 'Yes'|'No'|...|''}, sources: ['the application', ...], applicationId } }.
   Throws on a failed read (the callers say so rather than show blanks). */
function suggestRiskAnswers(studentIds) {
    const ids = Array.from(new Set((studentIds || []).map(n => parseInt(n, 10)).filter(n => n > 0)));
    const out = {};
    for (let k = 0; k < ids.length; k += 40) {
        const part = ids.slice(k, k + 40);
        const r = runSQLRows(weightedSourceSql(`e.Id IN (${part.join(',')})`), parentInterviewEnsureSQL() + 'GO\n');
        if (!r.ok) throw new Error('Could not read the application and interview answers: ' + r.error);
        r.rows.forEach(row => {
            const s = weightedSourcesFromRow(row);
            const answers = riskAnswersFromRecords(s.intake, s.enroll, s.interview);
            const sources = [];
            if (s.hasIntake) sources.push('the pre-enrollment application');
            if (s.hasInterview) sources.push('the Parent Interview');
            if (Object.keys(answers).some(c => answers[c]) && !sources.length) sources.push('the enrollment record');
            out[String(row.Id)] = { answers, sources, applicationId: s.applicationId };
        });
    }
    return out;
}

/* The total printed on a filed Weighted Eligibility form, or null when it cannot be
   read (missing file, a scan with no text layer, or no recognisable total line). The
   generated forms print "Total weighted points: N" (pdf-form.js drawScoreBanner).
   Cached by path + modified time: reading a PDF spawns pdftotext, and the list and
   roster ask for every child at once. A replaced form has a new mtime, so it rereads. */
const WEIGHTED_FORM_SCORE_CACHE = new Map();
function weightedScoreFromForm(full) {
    let st;
    try { st = fs.statSync(full); } catch (e) { return null; }
    const key = full + '|' + st.mtimeMs;
    if (WEIGHTED_FORM_SCORE_CACHE.has(key)) return WEIGHTED_FORM_SCORE_CACHE.get(key);
    let score = null;
    const ex = /\.pdf$/i.test(full) ? pdfToText(full) : { ok: false };
    if (ex.ok) {
        const t = String(ex.text || '');
        const m = t.match(/Total\s+weighted\s+points\s*:?\s*(\d{1,3})\b/i)
            || t.match(/Total\s+(?:eligibility\s+)?(?:points|score)\s*:?\s*(\d{1,3})\b/i);
        if (m) score = parseInt(m[1], 10);
    }
    /* Forms this server generated are written uncompressed (pdf-form.js), so the total
       is readable straight from the bytes even if pdftotext is unavailable or lays the
       line out differently. */
    if (score == null && /\.pdf$/i.test(full)) {
        try {
            const raw = fs.readFileSync(full).toString('latin1');
            const m2 = raw.match(/\(Total weighted points:\s*(\d{1,3})\)/);
            if (m2) score = parseInt(m2[1], 10);
        } catch (e) { /* unreadable: stays null */ }
    }
    WEIGHTED_FORM_SCORE_CACHE.set(key, score);
    return score;
}

/* Give every generated Weighted Eligibility PDF the same semantic index used by
   uploaded child evidence. The physical file stays in the permanent Administrative
   folder; ChildFiles says what it IS, and ISBETracking lets current checklist views
   recognize it without guessing from a filename. That semantic row is also the stable
   handoff a future SharePoint exporter can consume.

   This is a once-per-child document. Re-indexing replaces duplicate/stale generated
   metadata with one canonical active row; superseded physical PDFs are archived by the
   generator rather than deleted. */
function indexWeightedEligibilityDoc(studentId, fullPath) {
    const id = parseInt(studentId, 10);
    const root = findDocRoot();
    if (!id || !root || !fullPath) return { ok: false, error: 'Could not index the weighted eligibility form.' };
    const rel = path.relative(root, fullPath).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..')) return { ok: false, error: 'Weighted eligibility file is outside the document library.' };
    const year = currentSchoolYear();
    const fileName = path.basename(fullPath);
    const field = 'WeightedEligibility';
    const kind = 'generated';
    const sql = childFileEnsureSQL() + isbeTrackingEnsureSQL()
        + `DELETE FROM ChildFiles
WHERE StudentId=${id} AND FormField=${esc(field)} AND Kind=${esc(kind)};
INSERT INTO ChildFiles (StudentId,SchoolYear,FormField,Kind,FileName,RelPath,UploadedBy,UploadedAt)
VALUES (${id},${esc(year)},${esc(field)},${esc(kind)},${esc(fileName)},${esc(rel)},${esc('system-generated')},GETDATE());
`
        + trackingTickSQL(id, year, field);
    const r = runSQL(sql);
    if (!r.ok || r.sqlError) return { ok: false, error: r.error || r.sqlError || 'Could not index the generated form.' };
    return { ok: true, rel: rel, name: fileName, year: year };
}

/* Move superseded weighted PDFs out of the active Administrative folder without
   destroying them. Only the newly generated canonical PDF remains visible to either
   UI; prior bytes stay under _Archive/Weighted Eligibility for recovery or audit. */
function archiveWeightedEligibilityForms(files, administrativeFolder) {
    const list = Array.isArray(files) ? files.filter(Boolean) : [];
    if (!list.length) return { archived: 0, errors: [] };
    const archiveDir = path.join(administrativeFolder, DOC_ARCHIVE_DIR, 'Weighted Eligibility');
    const errors = [];
    let archived = 0;
    try { fs.mkdirSync(archiveDir, { recursive: true }); }
    catch (e) { return { archived: 0, errors: ['Could not create archive: ' + e.message] }; }

    list.forEach(full => {
        try {
            if (!fs.existsSync(full)) return;
            const base = path.basename(full);
            const ext = path.extname(base);
            const stem = base.slice(0, base.length - ext.length);
            let target = path.join(archiveDir, base);
            let n = 2;
            while (fs.existsSync(target)) {
                target = path.join(archiveDir, stem + ' (archived ' + n + ')' + ext);
                n++;
            }
            try { fs.renameSync(full, target); }
            catch (e) {
                fs.copyFileSync(full, target);
                if (!fs.existsSync(target) || fs.statSync(target).size !== fs.statSync(full).size) {
                    throw new Error('archive copy did not verify');
                }
                fs.unlinkSync(full);
            }
            archived++;
        } catch (e) {
            errors.push(path.basename(full) + ': ' + e.message);
        }
    });
    return { archived: archived, errors: errors };
}

/* Writes the child's one active, pre-filled Weighted Eligibility Determination
   into the permanent Administrative folder. Normal creation is idempotent: an existing
   PDF is indexed and returned. Refresh mode first builds and indexes a replacement,
   then archives every former active copy so no evidence is destroyed and both UIs have
   exactly one canonical document to open.

   The document is a finalized snapshot of the waiting-list score at enrollment. A
   criterion that does not score is shown unchecked with 0 points; missing historical
   answers are also treated as unselected/zero for this score presentation, never as a
   question mark or a light-gray potential score. */
function seedWeightedEligibilityDoc(studentId, opts) {
    // Weighted eligibility is an administrative document, so it lives in the child's
    // Administrative subfolder alongside the other required-for-everyone paperwork.
    const folder = childSubFolder(studentId, 'Administrative');
    if (folder.error) { console.warn('[SEED] ' + folder.error); return { ok: false, error: folder.error }; }

    const overwrite = !!(opts && opts.overwrite);
    let existing = [];
    try { existing = fs.readdirSync(folder.path); } catch (e) { /* new folder */ }
    const parent = path.dirname(folder.path);
    const isWeighted = n => /weighted eligibility/i.test(n) && /\.pdf$/i.test(n);
    const priorForms = existing.filter(isWeighted).map(n => path.join(folder.path, n));
    // Before the permanent Teacher/Administrative split, generated forms sat loose in
    // the child's parent folder. Recognize that legacy copy instead of creating a second.
    try {
        fs.readdirSync(parent).filter(isWeighted).forEach(n => priorForms.push(path.join(parent, n)));
    } catch (e) { /* parent unreadable — no legacy copy to consider */ }
    if (priorForms.length) {
        if (!overwrite) {
            const prior = priorForms.sort((a, b) => {
                try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch (e) { return 0; }
            })[0];
            const indexed = indexWeightedEligibilityDoc(studentId, prior);
            if (!indexed.ok) return { ok: false, error: indexed.error, rel: path.relative(findDocRoot() || '', prior).replace(/\\/g, '/') };
            invalidateDocCache();
            return { ok: true, skipped: true, path: prior, rel: indexed.rel, name: indexed.name };
        }
        // Refresh mode keeps priorForms in place until the replacement has been
        // written and indexed successfully. They are archived only at the end.
    }

    const recs = childRecordsForSeed(studentId);
    if (recs.error) { console.warn('[SEED] ' + recs.error); return { ok: false, error: recs.error }; }
    const { enroll, intake, interview } = recs;
    const programCode = String(enroll.PFA_PI_na || '').trim().toUpperCase();
    const programLabel = programCode === 'PFA' ? 'Preschool for All'
        : programCode === 'PI' ? 'Prevention Initiative'
        : (String(enroll.PFA_PI_na || '').trim() || 'Other / not assigned');
    const childName = (enroll.First_Name + ' ' + enroll.Last_Name).trim();

    const rows = [
        { label: 'Child', value: childName || ('Student ' + studentId) },
        { label: 'Date of birth', value: enroll.Birth_date || '\u2014' },
        { label: 'Enrollment date', value: enroll.Start_Date || '\u2014' },
        { label: 'Program', value: programLabel },
        { label: 'Household size', value: (intake.HouseholdSize || enroll.HouseholdSize || '\u2014') },
        { label: 'Household income', value: (intake.HouseholdIncome || enroll.HouseholdIncome || '\u2014') }
    ];

    /* Each criterion becomes a checklist item under its group heading: label + point
       weight on the left, the Yes/No answer right-aligned, applicable ones bold so the
       factors that actually drive eligibility stand out. A Yes adds its points to the
       running total — the same total the waiting list ranks by. */
    /* Score every criterion, tracking the qualifying factors (the Yeses that drive the
       score) so the redesigned document can lead with them, and grouping the full list
       for the audited table below. `points`, `applies` and `recorded` are passed to the
       PDF engine, which renders a tick gutter, a soft-grey label for non-applicable
       rows, and a right-aligned points column — instead of the old flat one-line-per
       "(label) (5 pts) - [ ] Yes [X] No" that was hard to scan. */
    let total = 0;
    const itemsByGroup = {};
    const subtotalByGroup = {};
    const qualifying = [];
    SEEDED_WEIGHTED_CRITERIA.forEach(c => {
        let ans = '';
        try { ans = seededYesNoOrBlank(c.from(intake, enroll, interview)); } catch (e) { ans = ''; }
        if (!ans) ans = 'No';
        const applies = ans === 'Yes';
        const pts = c.points || 0;
        if (applies) { total += pts; qualifying.push({ label: c.label, points: pts }); }
        const g = c.group || 'other';
        (itemsByGroup[g] = itemsByGroup[g] || []).push({
            label: (c.picc ? c.label + ' \u2014 ' + c.picc : c.label),
            points: applies ? pts : 0, applies: applies, recorded: true
        });
        subtotalByGroup[g] = (subtotalByGroup[g] || 0) + (applies ? pts : 0);
    });

    // The qualifying factors lead the document (highest-value first), so the reader sees
    // why the child scored what they did without hunting through the full list.
    qualifying.sort((a, b) => b.points - a.points);

    // One scored block per group, in the defined order; empty groups are skipped.
    const criteriaBlocks = WEIGHTED_CRITERIA_GROUPS
        .filter(([key]) => (itemsByGroup[key] || []).length)
        .map(([key, heading]) => ({ heading: heading, items: itemsByGroup[key], subtotal: subtotalByGroup[key] || 0 }));

    const blocks = [
        // Lead with the score banner + qualifying factors (PI5.H determination up top).
        { summary: { total: total, determination: 'Eligible', qualifying: qualifying } },
        { heading: 'All weighted eligibility criteria (PICC PI5.A / PI5.B\u2013G)',
          text: 'Applicable factors are ticked, bold, and show their awarded points. '
              + 'Every unchecked factor shows 0. Values come from the family\u2019s '
              + 'pre-enrollment submission, then the enrollment record and the Parent Interview.' },
        ...criteriaBlocks
    ];

    let pdf;
    try {
        pdf = buildFormPdf({
            title: 'Weighted Eligibility Determination',
            subtitle: 'Children of Promise LLC \u2014 ' + programLabel,
            rows: rows,
            blocks: blocks,
            signatures: [],
            footer: 'Children of Promise LLC \u2014 ' + new Date().toLocaleString('en-US')
        });
    } catch (e) {
        console.error('[SEED] could not build weighted eligibility PDF: ' + e.message);
        return { ok: false, error: e.message };
    }

    const stamp = new Date().toISOString().slice(0, 10);
    const safe = s => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
    const base = (safe(childName) || ('Student ' + studentId)) + ' - Weighted Eligibility - ' + stamp;
    let target = path.join(folder.path, base + '.pdf');
    let n = 2;
    while (fs.existsSync(target) && n < 50) { target = path.join(folder.path, base + ' (' + n + ').pdf'); n++; }
    try {
        fs.writeFileSync(target, pdf);
        console.log('[SEED] weighted eligibility -> ' + path.relative(findDocRoot() || '', target));
    } catch (e) {
        console.error('[SEED] could not write weighted eligibility PDF: ' + e.message);
        return { ok: false, error: e.message };
    }
    invalidateDocCache();   // new weighted-eligibility PDF filed — refresh the scan cache
    const indexed = indexWeightedEligibilityDoc(studentId, target);
    if (!indexed.ok) {
        // The canonical pointer did not switch, so remove only the new unindexed attempt;
        // every prior active PDF is still untouched in its original location.
        try { fs.unlinkSync(target); } catch (e) { /* best-effort cleanup */ }
        return {
            ok: false,
            error: 'The replacement PDF could not be recorded; the previous form was left unchanged: ' + indexed.error
        };
    }
    const archived = overwrite
        ? archiveWeightedEligibilityForms(priorForms, folder.path)
        : { archived: 0, errors: [] };
    if (archived.errors.length) {
        console.warn('[SEED] weighted archive warnings for #' + studentId + ': ' + archived.errors.join('; '));
    }
    invalidateDocCache();
    return {
        ok: true, path: target, rel: indexed.rel, name: indexed.name, total: total,
        archived: archived.archived, archiveWarnings: archived.errors
    };
}


// ── Captured signatures ──
// The signed document is a PDF in the child's folder, exactly where a scan of a
// signed sheet would go; this table only points at it. One row per child, year, form
// and role, and the roles of one form point at the same PDF. Re-signing re-points
// the rows and leaves every previously signed PDF on disk.
function childSignatureEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ChildSignatures')
    CREATE TABLE ChildSignatures (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StudentId INT NOT NULL,
        SchoolYear NVARCHAR(20),
        FormField NVARCHAR(60),
        Role NVARCHAR(20),
        SignedName NVARCHAR(200),
        RelPath NVARCHAR(500),
        SignedAt DATETIME,
        CapturedOn NVARCHAR(60)
    );
/* SigImagePath: the standalone signature JPEG for THIS role, filed beside the PDF.
   RelPath is the whole signed FORM as a PDF — the compliance artefact — and a PDF
   cannot be drawn on the signature pad's canvas, so reopening a signed form showed a
   blank pad. This column points the pad at the drawn signature itself so it can redraw
   it. Added guarded so it appears on databases created before the column existed. */
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='ChildSignatures' AND COLUMN_NAME='SigImagePath')
    ALTER TABLE ChildSignatures ADD SigImagePath NVARCHAR(500);
GO
`;
}

/* Files a per-child signed form: builds the signed PDF, writes it (and each role's
   signature image) into the child's Teacher folder, and records the ChildSignatures
   rows. Shared by the staff route (/api/child-signed-form) and the parent portal
   (/api/parent-portal/sign for ExitInterview), so a form signed by a teacher and one
   signed by a parent are filed identically. Returns { status, body } for sendJSON.

   d = { studentId, field, program, year, formTitle, rows, blocks, childName,
         capturedOn, signatures:[{ role:'parent'|'staff', label, name, date, dataUrl }] } */
function fileChildSignedForm(d) {
    const studentId = parseInt(d.studentId);
    if (!studentId) return { status: 400, body: { error: 'Invalid student id' } };
    if (!ISBE_TRACKING_COLUMNS.includes(d.field)) {
        return { status: 400, body: { error: 'Unknown form: ' + d.field } };
    }
    const year = resolveSchoolYear(d.year);
    const program = d.program === 'PFA' ? 'PFA' : 'PI';

    const incoming = Array.isArray(d.signatures) ? d.signatures : [];
    const signatures = [];
    for (const s of incoming) {
        const role = s.role === 'staff' ? 'staff' : s.role === 'parent' ? 'parent' : null;
        if (!role) return { status: 400, body: { error: 'Role must be parent or staff' } };
        const m = String(s.dataUrl || '').match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return { status: 400, body: { error: 'Expected a JPEG signature' } };
        const bytes = Buffer.from(m[1], 'base64');
        if (!bytes.length) return { status: 400, body: { error: 'A signature was empty' } };
        if (bytes.length > 2 * 1024 * 1024) return { status: 413, body: { error: 'A signature image is unreasonably large' } };
        signatures.push({ role: role, label: String(s.label || ''), name: String(s.name || ''),
                          date: String(s.date || ''), jpeg: bytes });
    }

    /* Editing an already-signed form (Option A): when the caller sends NO new
       signatures but a signed copy already exists, reuse the EXISTING signature
       images so the regenerated PDF keeps its signatures while picking up the edited
       content. Without this, a teacher who fixes an ASQ score without re-signing
       updated the database but left the filed PDF showing the old scores — the record
       and the evidence silently diverged. We reuse the stored SigImagePath JPEGs,
       keyed by role, from the ChildSignatures rows for this (student, year, field).
       `reusedSignatures` is set so the ChildSignatures rows are RE-POINTED at the new
       PDF below (not inserted fresh), preserving SignedName/SignedAt. */
    /* Roles the caller EXPLICITLY cleared (pressed Clear on an on-file signature and
       did not re-sign). These must NOT be reused by Option A below, and their stored
       ChildSignatures rows are deleted further down — otherwise an un-sign silently
       comes back on the next save. Validated to the two known roles. */
    const clearedRoles = (Array.isArray(d.clearedRoles) ? d.clearedRoles : [])
        .map(r => (r === 'staff' ? 'staff' : r === 'parent' ? 'parent' : null))
        .filter(Boolean);

    let reusedSignatures = false;
    if (!signatures.length) {
        // Exclude cleared roles from the reuse set so a deliberate clear is honored.
        const clearedFilter = clearedRoles.length
            ? ` AND Role NOT IN (${clearedRoles.map(r => esc(r)).join(',')})`
            : '';
        const existing = runSQLRows(
            `SELECT Role, ISNULL(SignedName,'') AS SignedName, ISNULL(SigImagePath,'') AS SigImagePath,
                    ISNULL(CONVERT(NVARCHAR(20),SignedAt,120),'') AS SignedAt
             FROM ChildSignatures
             WHERE StudentId=${studentId} AND SchoolYear=${esc(year)} AND FormField=${esc(d.field)}
               AND ISNULL(SigImagePath,'') <> ''${clearedFilter}`,
            childSignatureEnsureSQL());
        if (existing.ok && existing.rows.length) {
            const DR0 = findDocRoot();
            existing.rows.forEach(r => {
                if (!DR0) return;
                const abs = path.join(DR0, r.SigImagePath);
                let jpeg = null;
                try { if (fs.existsSync(abs)) jpeg = fs.readFileSync(abs); } catch (e) { jpeg = null; }
                if (jpeg && jpeg.length) {
                    signatures.push({
                        role: r.Role === 'staff' ? 'staff' : 'parent',
                        label: r.Role === 'staff' ? 'Staff signature' : 'Parent/Guardian signature',
                        name: r.SignedName, date: (r.SignedAt || '').slice(0, 10), jpeg: jpeg
                    });
                }
            });
            if (signatures.length) reusedSignatures = true;
        }
    }

    /* Normally a form is only worth filing once signed. allowUnsigned lets a caller
       file the PDF anyway (the Parent Interview does this: the program wants a filed
       document for every completed interview, signed on a pad or not, so there is
       always evidence in the child's folder). With no signatures the PDF simply draws
       its signature lines blank and no ChildSignatures rows are written. */
    /* Allow a clear-only save through: no signatures remain, but the caller explicitly
       cleared one or more roles. We still regenerate the PDF (now unsigned) and delete
       the cleared ChildSignatures rows below, which is how an un-sign actually sticks.
       A plain unsigned save with nothing cleared and no allowUnsigned is still refused. */
    if (!signatures.length && !d.allowUnsigned && !clearedRoles.length) {
        return { status: 400, body: { error: 'Nothing was signed, so there is nothing to file' } };
    }

    const folder = childSubFolder(studentId, 'Teacher');
    if (folder.error) return { status: 400, body: { error: folder.error } };

    let pdf;
    try {
        pdf = buildFormPdf({
            title: String(d.formTitle || d.field),
            subtitle: 'Children of Promise LLC \u2014 '
                + (program === 'PFA' ? 'Preschool for All' : 'Prevention Initiative') + ' \u2014 ' + year,
            rows: Array.isArray(d.rows) ? d.rows : [],
            blocks: Array.isArray(d.blocks) ? d.blocks : [],
            signatures: signatures,
            footer: 'Signed electronically in the Children of Promise portal on '
                + new Date().toLocaleString('en-US')
        });
    } catch (e) {
        return { status: 400, body: { error: 'Could not build the document: ' + e.message } };
    }

    const safe = s => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
    const stamp = new Date().toISOString().slice(0, 10);
    // "signed <date>" when there is a signature; "completed <date>" when filed unsigned,
    // so the filename does not claim a signature the document does not carry.
    const dateTag = (signatures.length ? 'signed ' : 'completed ') + stamp;
    const base = [safe(d.childName) || ('Student ' + studentId),
                  safe(d.formTitle || d.field), year, dateTag].join(' - ');
    let target = path.join(folder.path, base + '.pdf');
    let n = 2;
    while (fs.existsSync(target) && n < 50) { target = path.join(folder.path, base + ' (' + n + ').pdf'); n++; }
    try {
        fs.writeFileSync(target, pdf);
    } catch (e) {
        console.error('[SIGNED FORM]', e.message);
        return { status: 500, body: { error: 'Could not write the signed document' } };
    }
    invalidateDocCache();   // new signed PDF filed — refresh the scan cache
    const rel = path.relative(findDocRoot(), target).replace(/\\/g, '/');
    console.log('[SIGNED FORM] ' + pdf.length + ' bytes -> ' + rel);

    const baseName = path.basename(target, '.pdf');
    const sigImgRel = {};
    signatures.forEach(s => {
        try {
            const imgTarget = path.join(folder.path, baseName + ' - ' + s.role + ' signature.jpg');
            fs.writeFileSync(imgTarget, s.jpeg);
            sigImgRel[s.role] = path.relative(findDocRoot(), imgTarget).replace(/\\/g, '/');
        } catch (e) {
            console.warn('[SIGNED FORM] could not write ' + s.role + ' signature image: ' + e.message);
        }
    });

    let sql = childSignatureEnsureSQL();
    signatures.forEach(s => {
        const img = sigImgRel[s.role] || '';
        const where = `StudentId=${studentId} AND SchoolYear=${esc(year)} `
            + `AND FormField=${esc(d.field)} AND Role=${esc(s.role)}`;
        sql += `IF EXISTS (SELECT 1 FROM ChildSignatures WHERE ${where})
    UPDATE ChildSignatures SET SignedName=${esc(s.name)},RelPath=${esc(rel)},SigImagePath=${esc(img)},
        SignedAt=GETDATE(),CapturedOn=${esc(d.capturedOn)} WHERE ${where}
ELSE
    INSERT INTO ChildSignatures (StudentId,SchoolYear,FormField,Role,SignedName,RelPath,SigImagePath,SignedAt,CapturedOn)
    VALUES (${studentId},${esc(year)},${esc(d.field)},${esc(s.role)},${esc(s.name)},${esc(rel)},${esc(img)},GETDATE(),${esc(d.capturedOn)});
`;
    });
    /* Delete the stored signature rows for any role the caller explicitly cleared, so
       the un-sign actually takes effect. Guarded against a role that was both cleared
       and re-signed in the same save (can't happen from the pad, but belt-and-braces):
       only delete roles NOT present in the signatures just written. */
    const writtenRoles = signatures.map(s => s.role);
    clearedRoles.filter(r => writtenRoles.indexOf(r) === -1).forEach(role => {
        sql += `DELETE FROM ChildSignatures WHERE StudentId=${studentId} AND SchoolYear=${esc(year)} `
            + `AND FormField=${esc(d.field)} AND Role=${esc(role)};\n`;
    });
    /* A Parent Interview filed with no signature has no ChildSignatures row, so nothing
       would say where its PDF is and the monitoring zip could not find it. Record it as
       ChildFiles kind 'interviewpdf'. That kind is NOT a scan ('interviewform') and not a
       signature, so the roster still reads the interview as an unsigned draft. Once a
       signed copy exists the signature rows carry the PDF and this pointer is removed. */
    if (d.field === 'ParentInterview') {
        sql += childFileEnsureSQL()
            + `DELETE FROM ChildFiles WHERE StudentId=${studentId} AND FormField='ParentInterview' AND Kind='interviewpdf';\n`;
        if (!signatures.length) {
            sql += `INSERT INTO ChildFiles (StudentId,SchoolYear,FormField,Kind,FileName,RelPath,UploadedBy,UploadedAt)
VALUES (${studentId},${esc(year)},'ParentInterview','interviewpdf',${esc(path.basename(target))},${esc(rel)},${esc('system-generated')},GETDATE());\n`;
        }
    }
    const r = runSQL(sql);
    if (!r.ok) {
        return { status: 500, body: {
            error: 'The signed document was filed as "' + path.basename(target)
                 + '" but could not be recorded against the form: ' + r.error } };
    }
    return { status: 200, body: {
        success: true, relPath: rel, name: path.basename(target), bytes: pdf.length, sigImages: sigImgRel } };
}

/* Files the Parent Interview PDF for an interview that exists only as database rows (typed
   by the family in the parent portal). Same PDF, same folder and same records as a staff
   save, built from the schema's own printable blocks, so there is one document layout.
   A drawn signature (JPEG data URL) is filed as the parent's signature; anything else is
   filed as an unsigned copy. fd = the form answers keyed by schema id.
   Returns { status, body } like fileChildSignedForm. */
function fileInterviewPdfFromData(studentId, year, fd, meta) {
    const id = parseInt(studentId, 10);
    if (!id) return { status: 400, body: { error: 'Invalid student id' } };
    meta = meta || {};
    fd = fd || {};
    const s = runSQLRows(
        `SELECT ISNULL(First_Name,'') AS First_Name, ISNULL(Last_Name,'') AS Last_Name,
                ISNULL(CAST(Birth_date AS NVARCHAR(20)),'') AS Birth_date
         FROM rptMasterEnrollment WHERE Id=${id}`);
    if (!s.ok) return { status: 500, body: { error: 'Could not read the child: ' + s.error } };
    const kid = s.rows[0] || {};
    const childName = [kid.Last_Name, kid.First_Name].filter(Boolean).join(', ');
    const sig = String(meta.parentSignature || fd.parentSignature || '');
    const drawn = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(sig);
    return fileChildSignedForm({
        studentId: id, field: 'ParentInterview', program: 'PI', year: year,
        formTitle: 'Prevention Initiative Parent Interview Form',
        childName: childName, capturedOn: meta.capturedOn || 'parent portal',
        rows: [
            { label: 'Child', value: childName },
            { label: 'Date of birth', value: kid.Birth_date || '' },
            { label: 'Interview date', value: meta.interviewDate || '' },
            { label: 'Preferred language', value: meta.preferredLanguage || '' },
            { label: 'Translator needed', value: meta.translatorNeeded || '' },
            { label: 'Translator arrangements', value: meta.translatorArrangements || '' }
        ],
        blocks: piInterviewSchema.interviewFormBlocks(fd),
        allowUnsigned: true,
        signatures: drawn ? [{ role: 'parent', label: 'Parent/Guardian signature', name: '',
                               date: meta.interviewDate || '', dataUrl: sig }] : []
    });
}

/* Uploaded child evidence that is a scan or photo rather than something signed in
   the app: the parent's completed ASQ/ASE questionnaire, and the mid-year and
   end-year report cards. The file itself lives in the child's folder, exactly where
   a signed PDF would; this table points at it so the roster can tell a real upload
   from a hand-tick.

   Kind separates the two ASQ/ASE artefacts a monitor expects to find together — the
   parent's questionnaire ('questionnaire') and the teacher's scored summary (filed
   through ChildSignatures, not here) — from a report card ('report'). One row per
   child, year, form field and kind; re-uploading re-points the row and leaves the
   previous file on disk, the same never-destroy rule the signed forms follow. */
function childFileEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ChildFiles')
    CREATE TABLE ChildFiles (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StudentId INT NOT NULL,
        SchoolYear NVARCHAR(20),
        FormField NVARCHAR(60),
        Kind NVARCHAR(30),
        FileName NVARCHAR(300),
        RelPath NVARCHAR(500),
        UploadedBy NVARCHAR(120),
        UploadedAt DATETIME
    );
GO
`;
}

/* Parent Interview is a once-per-child artefact. An uploaded signed scan is the
   authoritative copy, regardless of the school year selected in the UI. Keep this
   lookup in one place so roster opening, parent access, and save guards agree. */
function latestParentInterviewScan(studentId) {
    const id = parseInt(studentId, 10);
    if (!id) return { ok: false, error: 'Invalid student id', row: null };
    const r = runSQLRows(
        `SELECT TOP 1 Id,StudentId,SchoolYear,FileName,RelPath,UploadedAt
         FROM ChildFiles
         WHERE StudentId=${id} AND FormField='ParentInterview' AND Kind='interviewform'
         ORDER BY UploadedAt DESC,Id DESC`,
        childFileEnsureSQL());
    if (!r.ok) return { ok: false, error: r.error, row: null };
    return { ok: true, row: r.rows[0] || null };
}

/* The "on file" checkbox state for each required child-file document (compliance
   Item 2). A scan attached through ChildFiles (field ChildDoc) is stronger evidence;
   this records a document confirmed present without a scan. One row per (student,
   year, docKey). */
function childDocChecklistEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ChildDocChecklist')
    CREATE TABLE ChildDocChecklist (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StudentId INT NOT NULL,
        SchoolYear NVARCHAR(20),
        DocKey NVARCHAR(40),
        OnFile BIT DEFAULT 0,
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
GO
`;
}

/* Where superseded evidence goes. Archiving MOVES a file here rather than deleting
   it: this is compliance evidence, and a monitor may still ask for the version that
   was current last year. The leading underscore keeps it sorted away from the item
   folders and gives the indexer one simple rule to skip. */
const DOC_ARCHIVE_DIR = '_Archive';

function isArchiveFolder(name) {
    return String(name || '').trim().toLowerCase() === DOC_ARCHIVE_DIR.toLowerCase();
}

/* Where a given evidence file should be archived to, as a library-relative folder.

   Layout is "<program>/<visit folder>/<item folder…>/<file>", so the archive goes at
   "<program>/<visit folder>/_Archive/<item folder…>". Keeping the originating folder
   name inside the archive answers the only question anyone browsing it will have:
   which checklist item was this evidence for.

   Pure so it can be tested without touching the filesystem. Returns { archiveRel }
   or { error } — never a guess, because the caller is about to move a file. */
function archiveTargetFor(rel) {
    const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean) return { error: 'relPath required' };
    const parts = clean.split('/').filter(Boolean);
    if (parts.some(isArchiveFolder)) return { error: 'That file is already archived' };
    // program / visit folder / …at least one more segment for the file itself
    if (parts.length < 3) {
        return { error: 'That file is not inside a monitoring visit folder' };
    }
    const visitRel = parts.slice(0, 2).join('/');
    const originRel = parts.slice(2, -1).join('/');   // '' for a file loose in the visit folder
    return { archiveRel: [visitRel, DOC_ARCHIVE_DIR, originRel].filter(Boolean).join('/') };
}

/* Is this library path inside a programme's monitoring-visit tree — the folders the
   compliance cards and the SharePoint export read? Child Files and Staff are NOT: their
   paths are stored in ChildFiles / ChildSignatures / StaffFileLinks rows, so renaming or
   relocating a file there would orphan the database record that points at it. */
function isMonitoringRel(rel) {
    const parts = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '').split('/').filter(Boolean);
    return parts.length >= 3
        && (parts[0] === 'Birth to Three' || parts[0] === 'Preschool for All')
        && /monitoring visit/i.test(parts[1])
        && !parts.some(isArchiveFolder)
        // The visit folder's own "Child or Family Files" holds signed per-child forms whose
        // ChildSignatures rows point at them by path — same reason as Child Files above.
        && !parts.some(isChildFileFolder);
}

/* Move one library file into its _Archive folder. Never deletes, never overwrites.

   Shared by /api/doc-archive (Remove) and /api/doc-replace (Update), so "the old copy
   goes to the archive" means exactly the same thing in both places. Returns
   { status, body } ready for sendJSON; body.archivedTo is the new relative path.

   rename first: it is atomic on the same volume. Falls back to copy-then-unlink only
   if the archive somehow lands on another volume, and the copy is verified before the
   original is removed — so a failure leaves the file where it was, never nowhere. */
function archiveDocFile(rel) {
    const full = resolveDocPath(rel);
    if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
        return { status: 404, body: { error: 'That file is not in the library' } };
    }
    const root = findDocRoot();
    if (!root) return { status: 500, body: { error: 'The document library is not reachable' } };

    const plan = archiveTargetFor(rel);
    if (plan.error) return { status: 400, body: { error: plan.error } };
    const archiveDir = resolveDocPath(plan.archiveRel);
    if (!archiveDir) return { status: 400, body: { error: 'Could not place that file in the archive' } };

    try {
        fs.mkdirSync(archiveDir, { recursive: true });
        const base = path.basename(full);
        let target = path.join(archiveDir, base);
        if (fs.existsSync(target)) {
            const ext = path.extname(base);
            const stem = base.slice(0, base.length - ext.length);
            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
            target = path.join(archiveDir, stem + ' (archived ' + stamp + ')' + ext);
        }
        try {
            fs.renameSync(full, target);
        } catch (e) {
            fs.copyFileSync(full, target);
            if (!fs.existsSync(target) || fs.statSync(target).size !== fs.statSync(full).size) {
                return { status: 500, body: { error: 'Copy into the archive did not verify; nothing was removed' } };
            }
            fs.unlinkSync(full);
        }
        invalidateDocCache();   // a file left the active tree — refresh the scan cache
        const newRel = path.relative(path.resolve(root), target).replace(/\\/g, '/');
        console.log('[ARCHIVE] ' + rel + '  ->  ' + newRel);
        return { status: 200, body: { success: true, archivedTo: newRel } };
    } catch (e) {
        console.error('[ARCHIVE] failed for ' + rel + ': ' + e.message);
        return { status: 500, body: { error: 'Could not archive that file: ' + e.message } };
    }
}

/* The monitoring-visit export, the ZIP writer and the replacement-naming rule live in
   monitoring-export.js so they can be tested on their own. The server supplies its
   library, indexer and SQL runner as dependencies. */
const monitoringExport = require('./monitoring-export.js');
const docReplacementName = monitoringExport.docReplacementName;
const DOC_ITEM_PREFIX_RE = monitoringExport.DOC_ITEM_PREFIX;
const writeZip = monitoringExport.writeZip;
function buildMonitoringExport(program, year) {
    return monitoringExport.buildMonitoringExport({
        findDocRoot, newestVisitFolder, indexYearFolder, resolveDocPath, runSQLRows,
        esc, childFileEnsureSQL, childSignatureEnsureSQL, docItemNumber
    }, program, year);
}

/* Checked-out state, and any note attached to a file. Only rows that need one
   exist: an unremarkable file has no row, so "no row" means available. Keyed on
   the path relative to DOC_ROOT so a file keeps its history if the tree moves. */
function docMetaEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='DocumentMeta')
    CREATE TABLE DocumentMeta (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        RelPath NVARCHAR(500) NOT NULL,
        ItemNumber NVARCHAR(40),
        SchoolYear NVARCHAR(20),
        Owner NVARCHAR(60),
        CheckedOutBy NVARCHAR(120),
        CheckedOutDate NVARCHAR(20),
        DueBackDate NVARCHAR(20),
        Notes NVARCHAR(MAX),
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
`;
}

/* Resolves a caller-supplied relative path inside DOC_ROOT.

   This is the security boundary for the whole feature. A request controls the
   path, so it is resolved and then checked to be genuinely inside the root —
   without that, "..\..\..\Windows\System32" would be served. Returns null on
   anything that escapes, which callers treat as 404 rather than explaining why. */
/* ── Document roots ──
   There are two places editable documents live: the compliance library (the
   default) and the PAS folder of handbooks and policies. Rather than a second
   resolver, a path may carry an explicit "<rootId>:" prefix, and resolveDocPath
   below stays the one and only boundary.

   The library is deliberately left UNPREFIXED. Every DocumentMeta row, every
   check-out record and every link already rendered by the checklist uses a bare
   library-relative path, so prefixing it would orphan all of them.

   A colon is a safe delimiter because Windows forbids it in a file name, so no
   real relative path inside either root can contain one. */
const DOC_ROOTS = {
    pas: () => path.join(__dirname, '..', 'PAS')
};

function splitDocRef(ref) {
    const s = String(ref == null ? '' : ref);
    const m = /^([a-z][a-z0-9]*):(.*)$/.exec(s);
    if (m && Object.prototype.hasOwnProperty.call(DOC_ROOTS, m[1])) {
        return { rootId: m[1], rel: m[2] };
    }
    return { rootId: '', rel: s };
}

function docRootFor(rootId) {
    if (!rootId) return findDocRoot();
    const fn = DOC_ROOTS[rootId];
    return fn ? fn() : null;
}

/* Resolves a caller-supplied path inside whichever root it names.

   This is the security boundary for the whole feature, for both roots. A request
   controls the path, so it is resolved and then checked to be genuinely inside the
   chosen root — without that, "..\..\..\Windows\System32" would be served. An
   unrecognised prefix is NOT treated as a root, it falls through to the library
   and then fails containment, so a guessed prefix cannot reach anything.

   Returns null on anything that escapes, which callers treat as 404 rather than
   explaining why. */
function resolveDocPath(ref) {
    if (!ref) return null;
    const { rootId, rel } = splitDocRef(ref);
    const docRoot = docRootFor(rootId);
    if (!docRoot) return null;
    const decoded = String(rel).replace(/\\/g, '/');
    if (!decoded || decoded.includes('\0')) return null;
    const root = path.resolve(docRoot);
    const full = path.resolve(root, decoded);
    const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
    if (full !== root && !full.startsWith(rootWithSep)) return null;
    return full;
}

/* ── Grant document folders (INCCRA – SSWG) ──────────────────────────────────
   Unlike the PFA/PI monitoring evidence, the grant folders are just an ordinary
   folder tree — no PICC item numbers to match on. They moved off SharePoint into
   the same server-owned library (DOC_ROOT/…/Operations), under one top folder that
   holds grant sub-folders (SSWG Grant, SSTG Grant, Appeal, Email, …), and inside
   SSWG Grant one folder per submission round (…/FY 2027 Round 2 Oct, Nov, Dec 2026).

   Browsed one folder at a time — a plain file explorer — so every past round stays
   archived and reachable rather than being flattened away. The page lands on the
   newest round by default and can walk up and down from there. Paths are kept
   relative to DOC_ROOT so files open through the same authenticated /api/doc-file
   endpoint the rest of the library uses.

   The process and timelines are not modelled yet on purpose: until that is worked
   out, this is deliberately just a browser over the folder as it already exists. */
const GRANT_ROOT_FOLDER = 'INCCRA - SSWG';

/* Resolves a caller-supplied sub-path to an absolute path INSIDE the grant folder,
   or null if it escapes. Same containment idea as resolveDocPath, scoped to the
   grant root so a request cannot browse the rest of the library from here. */
function resolveGrantPath(sub) {
    const DOC_ROOT = findDocRoot();
    if (!DOC_ROOT) return { error: 'The document library is not reachable from the server.' };
    const base = path.resolve(path.join(DOC_ROOT, GRANT_ROOT_FOLDER));
    const decoded = String(sub || '').replace(/\\/g, '/');
    if (decoded.includes('\0')) return { error: 'Invalid path' };
    const full = path.resolve(base, decoded);
    const baseWithSep = base.endsWith(path.sep) ? base : base + path.sep;
    if (full !== base && !full.startsWith(baseWithSep)) return { error: 'Invalid path' };
    return { DOC_ROOT, base, full };
}

/* Lists one directory inside the grant folder: its sub-folders and files, plus
   breadcrumb segments and the parent so the page can navigate. When called for the
   grant root with no sub-path, also reports the newest immediate SSWG round folder
   (by modified time) so the page can open straight on it. */
function browseGrantFolder(sub) {
    const r = resolveGrantPath(sub);
    if (r.error) return { ok: false, error: r.error, folder: GRANT_ROOT_FOLDER };
    const { DOC_ROOT, base, full } = r;
    if (!fs.existsSync(full)) {
        return { ok: false, error: 'That folder is not in the library.', folder: GRANT_ROOT_FOLDER };
    }
    const relOf = p => path.relative(DOC_ROOT, p).replace(/\\/g, '/');
    // Path relative to the grant root, used for navigation (breadcrumbs, sub-folders).
    const subOf = p => path.relative(base, p).replace(/\\/g, '/');

    let entries = [];
    try { entries = fs.readdirSync(full, { withFileTypes: true }); }
    catch (e) { return { ok: false, error: 'Could not read the folder: ' + e.message }; }

    const folders = [];
    const files = [];
    entries.forEach(e => {
        const p = path.join(full, e.name);
        let mtime = 0, size = 0;
        try { const st = fs.statSync(p); mtime = st.mtimeMs; size = st.size; } catch (err) { /* skip stat */ }
        if (e.isDirectory()) {
            folders.push({ name: e.name, sub: subOf(p), mtime });
        } else if (e.isFile()) {
            files.push({ name: e.name, rel: relOf(p), ext: path.extname(e.name).toLowerCase(), size, mtime });
        }
    });
    folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    // Breadcrumb from the grant root down to the current folder.
    const here = subOf(full);
    const crumbs = [{ name: GRANT_ROOT_FOLDER, sub: '' }];
    if (here) {
        const parts = here.split('/');
        let acc = '';
        parts.forEach(seg => { acc = acc ? acc + '/' + seg : seg; crumbs.push({ name: seg, sub: acc }); });
    }
    const parent = here ? here.split('/').slice(0, -1).join('/') : null;

    /* Where a first-time visitor should land: the most recent SSWG submission round.
       The rounds live one level down, inside the "SSWG Grant" folder, so from the root
       we descend into the SSWG folder first and pick ITS newest child. Falls back to the
       newest folder at the current level if there is no SSWG sub-folder. Only computed at
       the grant root; deeper folders return null so navigation stays put. */
    let newest = null;
    if (!here && folders.length) {
        const sswg = folders.find(f => /sswg/i.test(f.name));
        if (sswg) {
            const inner = resolveGrantPath(sswg.sub);
            if (!inner.error && fs.existsSync(inner.full)) {
                let kids = [];
                try {
                    kids = fs.readdirSync(inner.full, { withFileTypes: true })
                        .filter(d => d.isDirectory())
                        .map(d => {
                            const p = path.join(inner.full, d.name);
                            let m = 0; try { m = fs.statSync(p).mtimeMs; } catch (e) { /* skip */ }
                            return { sub: path.relative(base, p).replace(/\\/g, '/'), mtime: m };
                        });
                } catch (e) { /* fall through */ }
                if (kids.length) newest = kids.reduce((a, b) => (b.mtime > a.mtime ? b : a)).sub;
                else newest = sswg.sub; // SSWG folder holds files directly, not rounds
            }
        }
        if (!newest) newest = folders.reduce((a, b) => (b.mtime > a.mtime ? b : a)).sub;
    }

    return {
        ok: true, root: DOC_ROOT, folder: GRANT_ROOT_FOLDER,
        here, parent, crumbs, folders, files, newest
    };
}

/* ── Office editing (OnlyOffice Docs) ───────────────────────────────────────
   Editing a Word or Excel file in the browser needs a document server; nothing
   in Node can render .docx faithfully. OnlyOffice Docs Community Edition does
   the rendering, and this server supplies the file and receives it back.

   The whole feature is OFF unless COFP_ONLYOFFICE_URL is set, so this code is
   inert on a machine without it and cannot break the library.

   Flow:
     1. Browser asks us for an editor config for a document.
     2. We return a config naming a download URL and a callback URL, signed with
        a secret shared with OnlyOffice so neither end accepts forged requests.
     3. OnlyOffice fetches the file from the download URL.
     4. When the user finishes editing, OnlyOffice POSTs the callback with a URL
        to the edited file, and we write it back into the library.

   Set on the server:
       setx COFP_ONLYOFFICE_URL "http://localhost:8080" /M
       setx COFP_ONLYOFFICE_SECRET "a-long-random-string" /M
   The secret must match OnlyOffice's own JWT secret exactly. */
const ONLYOFFICE_URL = (process.env.COFP_ONLYOFFICE_URL || '').replace(/\/+$/, '');

/* The address OnlyOffice should use to fetch and return documents.

   By default the config hands it our public HTTPS hostname, which means the
   document server loops out to the internet and back to reach a file sitting on
   its own disk. That hairpin frequently fails on a VPS, and the symptom is an
   editor that loads and then reports the document as missing.

   Setting this to http://localhost keeps the fetch on the box:
       setx COFP_SELF_URL "http://localhost" /M

   Safe over plain HTTP because the traffic never leaves the machine, and the
   download is authenticated by a one-time key scoped to a single file. */
const SELF_URL = (process.env.COFP_SELF_URL || '').replace(/\/+$/, '');

/* Endpoints the document server calls, which must NOT be redirected to HTTPS.
   OnlyOffice does not follow the redirect, so a redirect reads to it as a failed
   download — the same "not found" symptom. */
const OFFICE_NO_REDIRECT = ['/api/office-file', '/api/office-callback'];
const ONLYOFFICE_SECRET = process.env.COFP_ONLYOFFICE_SECRET || '';
const ONLYOFFICE_ON = !!(ONLYOFFICE_URL && ONLYOFFICE_SECRET);

/* ── Staff Attainments ingest ───────────────────────────────────────────────
   Path to Poppler's pdftotext.exe, used to read an uploaded Gateways "Staff
   Education and Credentials" report so admins can refresh everyone's records
   from it. The project takes no npm dependencies, so extraction shells out to a
   real tool the same way the SQL transport shells out to sqlcmd.

   Set COFP_PDFTOTEXT to the full path if it is not on PATH. A few common install
   locations are tried so a plain "winget install" often needs no env var. If none
   is found the ingest endpoint fails loudly with instructions rather than guessing. */
const PDFTOTEXT_CANDIDATES = [
    process.env.COFP_PDFTOTEXT,
    'pdftotext',
    'C:\\Program Files\\poppler\\Library\\bin\\pdftotext.exe',
    'C:\\Program Files\\poppler\\bin\\pdftotext.exe',
    'C:\\poppler\\Library\\bin\\pdftotext.exe',
    'C:\\poppler\\bin\\pdftotext.exe'
].filter(Boolean);

// The uploaded report is kept beside the app, replacing the previous copy, so
// there is always exactly one current "Staff Attainments" file the server owns.
const ATTAINMENTS_DIR = path.join(__dirname, 'documents');
const ATTAINMENTS_FILE = 'Staff Attainments (current).pdf';

/* Extract text from a PDF using pdftotext -layout (preserves the column layout,
   which this parser relies on). Returns { ok, text } or { ok:false, error }. */
function pdfToText(pdfPath) {
    let lastErr = 'pdftotext was not found';
    for (const exe of PDFTOTEXT_CANDIDATES) {
        try {
            // -layout keeps columns roughly aligned; - sends text to stdout.
            const out = execSync('"' + exe + '" -layout -enc UTF-8 "' + pdfPath + '" -',
                { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
            return { ok: true, text: out };
        } catch (e) {
            lastErr = (e && (e.stderr || e.message)) || String(e);
            // ENOENT means this candidate path is not the tool; try the next.
        }
    }
    return { ok: false, error: lastErr };
}

/* Parse the pdftotext output of a Gateways Staff Education and Credentials report
   into one entry per person. Each entry:
     { name, registryId, credentials:[{type,level,awarded,expires}],
       pending:[{credential,level,received,reason}], raw }

   The report repeats a fixed block per person: a name line, then
   "Registry Member ID: N#####", a "Current Credentials" table, and a
   "Pending Gateways Credential Applications" table. We split on the Registry Member
   ID line (every person has exactly one) and read the two tables within each block.

   Deliberately forgiving: a line that does not look like a credential/pending row is
   skipped rather than guessed at, and the admin sees a preview before anything is
   written, so a mis-parse is caught by a human, never applied silently. */
function parseAttainments(text) {
    const lines = String(text || '').split(/\r?\n/);

    // Find every "Registry Member ID: N#####" and the name that precedes it.
    const idRe = /Registry\s+Member\s+ID:\s*(N\d+)/i;
    const blocks = [];
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(idRe);
        if (!m) continue;
        // The person's name is the most recent non-empty line above this one that is
        // not itself a label. In the report the name sits on its own line just above.
        let name = '';
        for (let j = i - 1; j >= 0 && j >= i - 6; j--) {
            const t = lines[j].trim();
            if (!t) continue;
            if (/Registry\s+Member|Expiration|Report as of|Gateways to Opportunity|Staff Education/i.test(t)) continue;
            // The layout puts the Gateways logo text on the name's line ("Molly Ellis    GATEWAYS"),
            // so keep only the first column.
            name = t.split(/\s{2,}/)[0].trim();
            break;
        }
        blocks.push({ name: name, registryId: m[1].toUpperCase(), start: i });
    }
    // Each block runs until the next block's start (or end of document).
    for (let b = 0; b < blocks.length; b++) {
        blocks[b].end = (b + 1 < blocks.length) ? blocks[b + 1].start : lines.length;
    }

    const CRED_TYPES = /(ECE Credential|Infant Toddler Credential|Illinois Director Credential|Director Credential)/i;
    const LEVEL_RE = /Level\s+(\d+|I{1,3}|IV|V?I{0,3})/i;

    return blocks.map(bk => {
        const body = lines.slice(bk.start, bk.end);
        const credentials = [];
        const pending = [];
        const cda = [];
        let section = '';
        body.forEach((line, bi) => {
            const t = line.trim();
            if (!t) return;
            if (/^Current Credentials/i.test(t)) { section = 'cred'; return; }
            if (/^Pending Gateways Credential Applications/i.test(t)) { section = 'pending'; return; }
            if (/^Educational Qualifications|^Current Employment|^Completed Degrees|^Some Coursework/i.test(t)) { section = ''; return; }

            if (section === 'cred') {
                /* A national CDA is not a Gateways level, but the credential pages read
                   "Infant/Toddler CDA" / "Preschool CDA" out of the record, so it is kept.
                   The setting often wraps onto the next line. */
                if (/Child Development Associate|\(CDA\)/i.test(t)) {
                    const look = t + ' ' + (body[bi + 1] || '');
                    const set = /infant\s*\/?\s*toddler/i.test(look) ? 'Infant/Toddler'
                        : /pre-?school/i.test(look) ? 'Preschool' : '';
                    if (!cda.includes(set)) cda.push(set);
                    return;
                }
                // e.g. "ECE Credential - Level 4   Department of Human Services   4/2/2025   12/31/2030"
                const cm = t.match(CRED_TYPES);
                if (!cm) return;
                const lv = t.match(LEVEL_RE);
                credentials.push({
                    type: cm[1].replace(/\s+/g, ' ').trim(),
                    level: lv ? lv[1] : '',
                    line: t
                });
            } else if (section === 'pending') {
                // e.g. "1156631428  Infant Toddler Credential  not yet determined  1/21/2025  Awaiting Work Experience"
                if (/^Application ID/i.test(t)) return;           // header row
                const pm = t.match(/^(\d{6,})\s+(.*)$/);          // starts with the application id
                if (!pm) return;
                const rest = pm[2];
                const cm = rest.match(CRED_TYPES);
                const reason = (rest.match(/(Awaiting[^.;]*|Pending[^.;]*|Missing[^.;]*)$/i) || [,''])[1].trim()
                    || rest.split(/\s{2,}/).pop().trim();
                pending.push({
                    applicationId: pm[1],
                    credential: cm ? cm[1].replace(/\s+/g, ' ').trim() : (rest.split(/\s{2,}/)[0] || '').trim(),
                    reason: reason
                });
            }
        });
        return { name: bk.name, registryId: bk.registryId, credentials, pending, cda };
    });
}

/* Build the values we would write for one parsed entry:
     gateways  - the highest/awarded credential line(s), summarised
     pendingNote - a one-line "Pending: ..." summary for the Notes field, or ''
   These are proposals; the admin approves before anything is written. */
function attainmentProposal(entry, reportDate) {
    /* Gateways credential summary: the HIGHEST level held per credential type.
       The report lists every level a person has passed through (ECE Level 1 AND
       Level 2), but holding Level 2 supersedes Level 1 — listing both reads as a
       mistake. So we keep only the top level for each credential type. Levels are
       Arabic (1-6) on ECE/ITC and Roman (I-III) on the Director credential, so the
       rank function handles both. */
    const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
    const levelRank = lv => {
        const s = String(lv || '').trim().toLowerCase();
        if (/^\d+$/.test(s)) return parseInt(s, 10);
        return ROMAN[s] || 0;
    };
    const bestByType = {};
    const typeOrder = [];
    entry.credentials.forEach(c => {
        const type = c.type;
        if (!(type in bestByType)) { bestByType[type] = c; typeOrder.push(type); }
        else if (levelRank(c.level) > levelRank(bestByType[type].level)) bestByType[type] = c;
    });
    const credStr = typeOrder
        .map(type => {
            const c = bestByType[type];
            return c.level ? (type + ' - Level ' + c.level) : type;
        })
        .join(', ');

    // Pending summary, e.g. "Pending: Infant Toddler Credential (Awaiting Work Experience)"
    const pendingStr = entry.pending.length
        ? 'Pending: ' + entry.pending.map(p =>
            p.credential + (p.reason ? ' (' + p.reason + ')' : '')).join('; ')
        : '';

    /* The same credentials in the compact form the staff record's "Credentials held"
       field uses ("ECE Level 4, IT Level 2, Director Level I"). Standard 4 and the
       credential tabs read the levels out of THAT field first, so refreshing only the
       Gateways text would leave a stale lower level winning. */
    const held = [];
    const compact = (type, label) => {
        const c = bestByType[typeOrder.find(t => t.toLowerCase() === type) || ''];
        if (c && c.level) held.push(label + ' Level ' + c.level);
    };
    compact('ece credential', 'ECE');
    compact('infant toddler credential', 'IT');
    typeOrder.filter(t => /director credential/i.test(t)).slice(0, 1).forEach(t => {
        const c = bestByType[t];
        if (c && c.level) held.push('Director Level ' + c.level);
    });

    (entry.cda || []).forEach(set => held.push(set ? set + ' CDA' : 'CDA'));

    /* The Notes field is REFRESHED from the report, not appended to: one dated line saying
       what the Registry shows as open today. (The wording avoids "pending" when there is
       nothing open, because the staff page flags any note containing that word.) */
    const stamp = 'Per Gateways report' + (reportDate ? ' ' + reportDate : '') + '. ';
    const notes = stamp + (pendingStr ? pendingStr + '.' : 'No open Gateways applications.');

    return { gateways: credStr, pendingNote: pendingStr, held: held, notes: notes };
}

/* Rebuild a "Credentials held" string from the Registry report: the ECE / Infant Toddler /
   Director levels come from the report, and anything else the office wrote there (CDA,
   Paraprofessional...) is kept as it was. Levels the report no longer shows are dropped,
   which is why the preview lists the before and after for a person to read. */
function mergeHeldCredentials(existing, held) {
    const LEVEL = [
        /\bECE(?:\s*Credential)?\s*-?\s*Level\s*\d\b/gi,
        /\b(?:ITC|IT|Infant\s*\/?\s*Toddler)(?:\s*Credential)?\s*-?\s*Level\s*\d\b/gi,
        /\b(?:Illinois\s+)?Director(?:\s*Credential)?\s*-?\s*Level\s*(?:III|II|I|\d)\b/gi
    ];
    let rest = String(existing || '');
    LEVEL.forEach(re => { rest = rest.replace(re, ''); });
    // The report's CDA replaces any CDA wording already typed, so it is not listed twice.
    if (held.some(h => /\bCDA\b/.test(h))) {
        rest = rest.replace(/\b(?:Infant\s*\/?\s*Toddler|Preschool|Pre-?school)?\s*\bCDA\b/gi, '');
    }
    const keep = rest.split(',').map(s => s.trim()).filter(Boolean);
    return held.concat(keep).join(', ');
}

/* Replace an existing "Pending: ..." sentence in a Notes field with a fresh one,
   or append it, without disturbing the rest of the human-written trail. Returns the
   updated notes. If there is no pending item, any existing "Pending: ..." sentence is
   removed (the item cleared). */
function applyPendingToNotes(notes, pendingNote) {
    let n = String(notes || '');
    // Strip any existing "Pending: ... ." sentence (up to a period or end).
    n = n.replace(/\s*Pending:[^.]*\.?/i, '').replace(/\s{2,}/g, ' ').trim();
    if (pendingNote) {
        n = (n ? n + ' ' : '') + pendingNote + '.';
    }
    return n;
}

/* ── Work & Practical Experience Verification (PD75a) parse ──────────────────
   Best-effort read of a staff member's completed Work History / Work Experience
   form so the electronic version (PAS staff-work-history.html) can be pre-filled
   for the person to review. It is never authoritative: the director and the
   employee check every field before it counts toward a credential.

   PD75a is organised by AGE GROUP — Infant/Toddler, Preschool, School-Age — plus a
   Director/Administrator section for staff who have run the centre rather than taught
   one age group. Each has the same shape: a position line, Start/End dates, and an
   hrs/wk x wks/yr x years = total row. This reads pdftotext -layout output, which
   keeps a label and its written value on the same visual line, so the strategy is
   to find each label and take the text that trails it (or, when the value wraps to
   the next line, the next non-empty line).

   Everything returned maps onto the data-k names the electronic form already uses,
   so the client can drop the values straight in. A field that cannot be read with
   any confidence is simply left out rather than guessed. */
function parseWorkHistory(text) {
    const raw = String(text || '');
    // Collapse runs of spaces the -layout option inserts, keep line breaks.
    const lines = raw.split(/\r?\n/).map(l => l.replace(/\u00a0/g, ' ').replace(/[ \t]{2,}/g, ' ').trim());
    const joined = lines.join('\n');
    const out = {};

    const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Every label that can appear on the form, as plain text. Used to cut a captured
    // value where the NEXT label begins on the same visual line — pdftotext -layout
    // keeps a label and the value written on its rule together on one line.
    const ALL_LABELS = [
        'Registry Member ID', 'Registry ID', 'Registry',
        'Start Date (MO/YR)', 'Start Date', 'End Date (MO/YR)', 'End Date',
        'Hours per week', 'x Weeks per year', 'Weeks per year', 'x # of years', '# of years',
        'of years', '= Total Hours', 'Total Hours',
        'Contact Name and Title', 'Contact Name', 'Company Name', 'Company Address', 'Company Phone',
        'Name'
    ];
    // Trim a captured value at the first following label, drop a stray "(MO/YR)"
    // fragment that a date rule carries, and tidy leading/trailing ruling characters.
    const cut = (val) => {
        let v = String(val == null ? '' : val);
        let best = v.length;
        for (const lab of ALL_LABELS) {
            const m = v.match(new RegExp('\\s*' + esc(lab) + '\\s*[:\\-]', 'i'));
            if (m && m.index < best) best = m.index;
        }
        v = v.slice(0, best);
        v = v.replace(/^\s*\(MO\/YR\)\s*[:\-]?\s*/i, '');
        return v.replace(/^[\s._·—–:-]+/, '').replace(/[\s._·]+$/, '').trim();
    };

    // The value written after a label, cut at the next label. `within` limits the
    // search to a block of lines (defaults to the whole document). Labels are plain
    // text; escaping happens here, once.
    const after = (label, within) => {
        const src = within || lines;
        const re = new RegExp(esc(label) + '\\s*[:\\-]?\\s*(.*)', 'i');
        for (const l of src) {
            const m = l.match(re);
            if (m) { const v = cut(m[1]); if (v !== '') return v; }
        }
        return null;
    };
    const set = (k, v) => { if (v != null && String(v).trim() !== '') out[k] = String(v).trim(); };

    set('name', after('Name'));
    // "Registry Member ID" is the form's label; "Registry ID" is the common variant.
    // A bare "Registry" is deliberately NOT a fallback — it captures the tail of the
    // very label it is trying to read on a blank form.
    let regId = after('Registry Member ID') || after('Registry ID');
    // Only keep something that looks like a Registry number (N followed by digits, or
    // a run of digits), so a stray label fragment never lands in the field.
    if (regId && /(?:^|\b)(N?\d{5,})\b/i.test(regId)) regId = regId.match(/(N?\d{5,})/i)[1];
    else if (regId && !/\d/.test(regId)) regId = null;
    set('registryId', regId);

    /* Each age group is a block that starts at its heading and runs until the next
       heading (or the Contact section). Within a block the labels repeat, so scoping
       the search to the block is what keeps infant/toddler hours out of the preschool
       row. */
    const groups = [
        { prefix: 'it', heads: ['Infant/Toddler Teaching Position', 'Infant / Toddler', 'Infant/Toddler'] },
        { prefix: 'ps', heads: ['Preschool Teaching Position', 'Preschool'] },
        { prefix: 'sa', heads: ['School-Age Teaching Position', 'School Age', 'School-Age'] },
        { prefix: 'dir', heads: ['Director / Administrator Position', 'Director/Administrator', 'Director'] }
    ];
    // Where each heading first appears, so a block can be bounded by the next one.
    const headIndex = (heads) => {
        for (const h of heads) {
            const i = lines.findIndex(l => new RegExp('^' + esc(h), 'i').test(l));
            if (i >= 0) return i;
        }
        return -1;
    };
    const starts = groups.map(g => ({ g, at: headIndex(g.heads) }));
    const contactAt = lines.findIndex(l => /^Contact (Name|Information)/i.test(l));

    starts.forEach((s, gi) => {
        if (s.at < 0) return;
        // The block ends at the next found heading, or the contact section, or the end.
        const laterStarts = starts.map(x => x.at).filter(a => a > s.at);
        let end = laterStarts.length ? Math.min(...laterStarts) : lines.length;
        if (contactAt > s.at && contactAt < end) end = contactAt;
        const block = lines.slice(s.at, end);
        const p = s.g.prefix;

        // Same after() logic, confined to this block's lines.
        const blockAfter = (label) => after(label, block);

        // Position: the heading line may carry the role after the colon; otherwise the
        // first non-empty, non-label line under it is the written position.
        let pos = blockAfter(s.g.heads[0]);
        if (!pos) {
            const labelish = /(Start Date|End Date|Hours per week|Weeks per year|of years|Total Hours|Teaching Position)/i;
            const cand = block.slice(1).find(l => l && !labelish.test(l));
            if (cand) pos = cand;
        }
        set(p + 'Position', pos);

        set(p + 'Start', blockAfter('Start Date (MO/YR)') || blockAfter('Start Date'));
        set(p + 'End', blockAfter('End Date (MO/YR)') || blockAfter('End Date'));

        // The hours/weeks/years line often reads "40 x 52 x 3 = 6240" on one line, so
        // pull it as a group first, then fall back to per-label reads.
        const eq = block.map(l => l.match(/(\d[\d,.]*)\s*[xX*]\s*(\d[\d,.]*)\s*[xX*]\s*(\d[\d,.]*)\s*=\s*([\d,]+)/))
            .find(Boolean);
        if (eq) {
            set(p + 'Hrs', eq[1]); set(p + 'Wks', eq[2]); set(p + 'Yrs', eq[3]); set(p + 'Total', eq[4]);
        } else {
            const numAfter = (label) => {
                const v = blockAfter(label);
                if (v == null) return null;
                const m = v.match(/[\d,.]+/);
                return m ? m[0] : null;
            };
            set(p + 'Hrs', numAfter('Hours per week'));
            set(p + 'Wks', numAfter('Weeks per year') || numAfter('x Weeks per year'));
            set(p + 'Yrs', numAfter('of years') || numAfter('# of years'));
            set(p + 'Total', numAfter('Total Hours') || numAfter('= Total Hours'));
        }
    });

    // Contact / company block, read from the whole document (single occurrence).
    set('contactName', after('Contact Name and Title') || after('Contact Name'));
    set('companyName', after('Company Name'));
    set('companyAddress', after('Company Address'));
    set('companyPhone', after('Company Phone'));

    // A rough confidence signal for the caller: did we get anything beyond a name?
    const fieldCount = Object.keys(out).length;
    return { fields: out, fieldCount: fieldCount, sawForm: /Work\s*&?\s*Practical Experience|Work Experience|PD75a/i.test(joined) };
}

/* ── Professional Development Record (PDR) parse ─────────────────────────────
   One person per PDR. From pdftotext output we read the Section One summary tables
   (they are unambiguous) and the dated training rows:

     registryId       from "Record for: Name (N#####)"
     name             the name in that same line
     totalCreditHours from the "Total Credit Hours  ECE/CD  ECE-Related ..." table
     eceCdHours       the ECE/CD column of that table
     transcriptReviewed  true if "Official Transcripts have been reviewed" appears
     pdHoursThisYear  sum of training contact hours whose date is in the CURRENT
                      calendar year (the ExceleRate 20-hr/yr figure)

   PD hours are counted from Section Three (Registry-approved, verified attendance)
   plus Sections Four/Five (verified conferences). Section Six is self-reported and
   largely duplicates Section Three, so it is NOT added — counting it would roughly
   double the total. Every training row carries a date, so "this year" is decided per
   row. The admin sees the number in a preview before it is written. */
/* The seven Gateways Content Areas, in the exact order the PDR's Section Three
   summary table prints them, keyed to the same three-letter codes the credential
   framework uses (HGD/HSW/OA/CPD/IRE/FCR/PPD). Order matters: the parser pairs the
   area rows to their hour figures by this order. */
const PDR_CONTENT_AREAS = [
    { code: 'HGD', name: 'Human Growth and Development' },
    { code: 'HSW', name: 'Health, Safety and Well-Being' },
    { code: 'OA',  name: 'Observation and Assessment' },
    { code: 'CPD', name: 'Curriculum or Program Design' },
    { code: 'IRE', name: 'Interactions, Relationships and Environments' },
    { code: 'FCR', name: 'Family and Community Relationships' },
    { code: 'PPD', name: 'Personal and Professional Development' }
];

/* The Gateways credentials on a PDR, with the date each was awarded. Section One prints
     "Current Valid Professional Credentials and Certifications"
     "ECE Credential - Level 5   1/25/2022   12/31/2027 Department of Human Services"
   one per line (the type, then the date awarded, then the date it expires). Returns
   [{ type:'ece'|'it'|'dir'|'cda', level:Number, label, awarded:'YYYY-MM-DD' }]. Used to say
   what someone held on a given date (a development plan's start), not only today. */
function pdrCredentials(text) {
    const out = [];
    const ROMAN = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6 };
    const iso = (m, d, y) => y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    String(text || '').split(/\r?\n/).forEach(raw => {
        const l = raw.replace(/\s+/g, ' ').trim();
        let m = l.match(/^(ECE|Infant\s*\/?\s*Toddler|Illinois Director)\s+Credential\s*-?\s*Level\s+(VI|IV|V|I{1,3}|\d)\b\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i);
        if (m) {
            const type = /^ece/i.test(m[1]) ? 'ece' : /director/i.test(m[1]) ? 'dir' : 'it';
            const level = /^\d$/.test(m[2]) ? +m[2] : (ROMAN[m[2].toUpperCase()] || 0);
            out.push({ type, level, label: m[1].replace(/\s+/g, ' ') + ' Credential Level ' + m[2], awarded: iso(m[3], m[4], m[5]) });
            return;
        }
        m = l.match(/^(?:Child Development Associate|CDA)\b[^0-9]*?(\d{1,2})\/(\d{1,2})\/(\d{4})/i);
        if (m) out.push({ type: 'cda', level: 0, label: 'CDA', awarded: iso(m[1], m[2], m[3]) });
    });
    return out;
}

function parsePdr(text) {
    const lines = String(text || '').split(/\r?\n/);
    const out = {
        registryId: '', name: '',
        totalCreditHours: null, eceCdHours: null, eceRelatedHours: null,
        transcriptReviewed: false, pdHoursThisYear: 0, trainingRowsCounted: 0,
        contentAreas: null, contentAreasTotal: null, courses: [],
        eceCdCourseTotal: null, eceRelatedCourseTotal: null
    };

    // "Record for: Paige Holliday (N452129)"
    for (const l of lines) {
        const m = l.match(/Record for:\s*(.+?)\s*\((N\d+)\)/i);
        if (m) { out.name = m[1].trim(); out.registryId = m[2].toUpperCase(); break; }
    }

    out.transcriptReviewed = /Official Transcripts have been reviewed/i.test(text);

    /* College hours summary. The header row is
         "Total Credit Hours   ECE / CD   ECE-Related   School-Age / Youth   Business / Admin"
       and the very next line with numbers holds the values in the same order. */
    for (let i = 0; i < lines.length; i++) {
        if (/Total Credit Hours/i.test(lines[i]) && /ECE\s*\/\s*CD/i.test(lines[i])) {
            // Find the next line that is a row of numbers.
            for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
                const nums = (lines[j].match(/\d+(?:\.\d+)?/g) || []).map(Number);
                if (nums.length >= 3) {
                    out.totalCreditHours = nums[0];
                    out.eceCdHours = nums[1];
                    out.eceRelatedHours = nums[2];
                    break;
                }
            }
            break;
        }
    }

    /* Training hours for the current calendar year. Training rows begin with a
       M/D/YYYY date and end with a contact-hours number. We only sum rows inside
       Sections Three/Four/Five (verified), stopping at Section Six (self-reported)
       so hours are not double counted. */
    const thisYear = new Date().getFullYear();
    let counting = false;
    for (const raw of lines) {
        const l = raw.trim();
        if (/^Section Three/i.test(l)) { counting = true; continue; }
        if (/^Section Six/i.test(l)) { counting = false; continue; }   // self-reported: skip
        if (/^Section (One|Two)/i.test(l)) { counting = false; continue; }
        if (!counting) continue;
        // A training row: starts with a date, ends with an hours value.
        const dm = l.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
        if (!dm) continue;
        const year = parseInt(dm[3], 10);
        // The contact hours are the last number on the line (e.g. "... 8.00").
        const hrsMatch = l.match(/(\d+(?:\.\d+)?)\s*$/);
        if (!hrsMatch) continue;
        const hrs = parseFloat(hrsMatch[1]);
        if (year === thisYear && isFinite(hrs)) {
            out.pdHoursThisYear += hrs;
            out.trainingRowsCounted++;
        }
    }
    // Round to 2dp to avoid float noise like 63.00000001.
    out.pdHoursThisYear = Math.round(out.pdHoursThisYear * 100) / 100;

    /* The individual verified trainings (Sections Three to Five; Six is self-reported
       and is not evidence). Each is { date: 'YYYY-MM-DD', title, hours }. A long title
       wraps onto the next line, so a row's title is the line plus any continuation
       line that does not start a new row. */
    out.trainings = [];
    (function parseTrainings() {
        let on = false, cur = null;
        /* A row reads "<date> <title> <hours> <trainer>", and a long title or trainer
           wraps. Split at the hours figure (two decimals, e.g. 6.00) so the trainer's
           name is not left glued to the title, and hours are found even when a trainer
           follows them. With no hours figure the row is left as it was. */
        const flush = () => {
            if (cur) {
                const m = cur.title.match(/^(.*?)\s+(\d{1,3}\.\d{2})(?=\s|$)\s*(.*)$/);
                if (m) { cur.title = m[1].trim(); cur.hours = parseFloat(m[2]); cur.trainer = m[3].trim(); }
                out.trainings.push(cur);
            }
            cur = null;
        };
        for (const raw of lines) {
            const l = raw.trim();
            if (/^Section (Three|Four|Five)/i.test(l)) { flush(); on = true; continue; }
            if (/^Section (One|Two|Six)/i.test(l)) { flush(); on = false; continue; }
            if (!on) continue;
            const dm = l.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(.*)$/);
            if (dm) {
                flush();
                const hm = dm[4].match(/(\d+(?:\.\d+)?)\s*$/);
                cur = { date: dm[3] + '-' + String(dm[1]).padStart(2, '0') + '-' + String(dm[2]).padStart(2, '0'),
                        title: dm[4], hours: hm ? parseFloat(hm[1]) : null };
            } else if (cur && l && !/^(Printed|Page|This document|Opportunity|Total|Contact Hrs|Gateways to|All trainings|Registry|Attendance|are listed)/i.test(l)) {
                cur.title += ' ' + l;
            } else { flush(); }
        }
        flush();
    })();

    /* ── Training hours by Gateways Content Area ─────────────────────────────
       Section Three ends with a table Gateways has already totalled by content
       area — far more reliable than trying to code each training title. It prints
       as two side-by-side tables ("Gateways to Opportunity Content Area" and "CDA
       Subject Area"); we want only the Gateways side.

       pdftotext can lay this out two ways depending on the PDF's internal boxes:
         (a) each area name and its hours on the SAME line (the visual table), or
         (b) all seven area names stacked, then all seven numbers stacked below.
       Case (a) is unambiguous — match the name, read the number on that line.
       Case (b) we pair by ORDER, which is safe only because the names print in the
       fixed framework order (PDR_CONTENT_AREAS). Either way we then check the sum
       against the printed "Total Hours in Gateways Areas" and only trust the result
       if it matches, so a mis-pairing cannot quietly write wrong numbers. */
    (function parseContentAreas() {
        /* The real pdftotext layout (confirmed against Paige's PDR) prints the two
           tables SIDE BY SIDE, one row per line:

             Human Growth and Development        23.00   Health & Safety        21.00
             Health, Safety and Well-Being       12.00   Physical/Intellectual   9.00
             ...

           So each Gateways area name is followed on the SAME line by its hours, and
           then by the CDA column's name and number. We match each Gateways area name
           and take the FIRST number after it — that is the Gateways figure. The CDA
           number sits further right and is never the first match. */
        let start = -1, printedTotal = null;
        for (let i = 0; i < lines.length; i++) {
            if (/Gateways to Opportunity Content Area/i.test(lines[i])) { start = i; break; }
        }
        if (start < 0) return;

        // Where the block ends: the "Total Hours in Gateways Areas: 63.00" line.
        let end = lines.length;
        for (let i = start; i < lines.length; i++) {
            const tm = lines[i].match(/Total Hours in Gateways Areas:?\s*(\d+(?:\.\d+)?)/i);
            if (tm) { printedTotal = parseFloat(tm[1]); end = i; break; }
        }

        const byCode = {};
        let hits = 0;
        for (const area of PDR_CONTENT_AREAS) {
            for (let i = start; i < end; i++) {
                const pos = lines[i].indexOf(area.name);
                if (pos === -1) continue;
                const after = lines[i].slice(pos + area.name.length);
                const nm = after.match(/(\d+(?:\.\d+)?)/);
                if (nm) { byCode[area.code] = parseFloat(nm[1]); hits++; }
                break;
            }
        }
        if (!hits) return;

        const sum = Math.round(Object.keys(byCode)
            .reduce((t, k) => t + (isFinite(byCode[k]) ? byCode[k] : 0), 0) * 100) / 100;
        // Trust the breakdown only if it reconciles with the printed total (small
        // rounding tolerance). Otherwise leave it null rather than write a guess.
        if (printedTotal != null && Math.abs(sum - printedTotal) > 0.5) {
            out.contentAreas = null;
            out.contentAreasTotal = printedTotal;
            return;
        }
        out.contentAreas = byCode;
        out.contentAreasTotal = printedTotal != null ? printedTotal : sum;
    })();

    /* ── Section Two: the individual college courses ─────────────────────────
       "Detailed Course Listing" lists each course as:
         Semester  Year  Prefix Nbr  Course Name                     Credit Hours
         Summer    2024  ECE 114     Child Health Maintenance         3.00
       We read the course prefix+number (e.g. "ECE 114"), the name, and the trailing
       credit hours. These let the card map a person's coursework to the Gateways
       content areas it covers. We only read between "Section Two" (Detailed Course
       Listing) and "Section Three", so training rows are never mistaken for courses. */
    (function parseCourses() {
        let inSection = false;
        /* Which sub-list we are in. The PDR splits the courses under two headings —
           "ECE/CD Coursework" and "ECE-Related Coursework" — and only the ECE/CD
           hours count toward the credential's college gate. Tagging each course with
           its list is what lets the card explain why (e.g.) six courses total 12
           ECE/CD hours: the other two are ECE-Related. */
        let section = 'ececd';   // ececd | ecerelated
        for (const raw of lines) {
            const l = raw.trim();
            if (/^Section Two/i.test(l) || /Detailed Course Listing/i.test(l)) { inSection = true; continue; }
            if (/^Section Three/i.test(l)) break;
            if (!inSection) continue;
            // The two sub-list headings flip which section the rows below belong to.
            if (/^ECE-Related Coursework/i.test(l)) { section = 'ecerelated'; continue; }
            if (/^ECE\/CD Coursework/i.test(l)) { section = 'ececd'; continue; }
            /* The PDR prints an authoritative per-section total; capture it so the card
               can show a figure that reconciles with the transcript exactly. */
            const tot = l.match(/^Total\s+ECE\/CD\s+Hours:?\s*(\d+(?:\.\d+)?)/i);
            if (tot) { out.eceCdCourseTotal = parseFloat(tot[1]); continue; }
            const totR = l.match(/^Total\s+ECE-Related\s+Hours:?\s*(\d+(?:\.\d+)?)/i);
            if (totR) { out.eceRelatedCourseTotal = parseFloat(totR[1]); continue; }
            // Skip the remaining headers, institution names, and grand-total lines.
            if (/^(Semester|Total|Note:)/i.test(l)) continue;
            /* A course row: a term word, a year, then PREFIX NBR, a name, and hours.
               Match a 2-4 letter prefix + number anywhere in the line, the trailing
               credit-hours number, and take the text between them as the name. */
            const cm = l.match(/\b([A-Z]{2,4})\s+(\d{2,4}[A-Z]?)\b\s+(.+?)\s+(\d+(?:\.\d+)?)\s*$/);
            if (!cm) continue;
            const nbr = cm[1] + ' ' + cm[2];
            const name = cm[3].replace(/\s{2,}/g, ' ').trim();
            const hours = parseFloat(cm[4]);
            // Guard against picking up a term/year prefix as the course name.
            if (!name || /^\d/.test(name)) continue;
            out.courses.push({ nbr: nbr, name: name, hours: isFinite(hours) ? hours : null,
                section: section });
        }
    })();

    return out;
}

// Which extensions OnlyOffice can actually edit, as opposed to only display.
const OFFICE_EDITABLE = { '.docx': 'word', '.xlsx': 'cell', '.pptx': 'slide' };
const OFFICE_VIEWABLE = { '.doc': 'word', '.xls': 'cell', '.ppt': 'slide', '.pdf': 'word' };

/* Paths the OnlyOffice editor requests, proxied through this site so the
   document server needs no public port. Order does not matter; these are matched
   as prefixes. Kept in one place because a version upgrade can add to the list,
   and a missing prefix shows up as an editor that half-loads. */
/* OnlyOffice also serves its assets under a version-and-hash prefix, e.g.
       /9.4.0-f19a704d416ba1e465d291ae249d3c81/web-apps/...
   That prefix changes with every release, so it cannot be listed. Matching the
   shape instead. Missing this produced a plain "Not Found" from our own static
   handler: the editor script loaded, then every asset it asked for 404'd. */
// The version must be followed by a separator, not run straight into more
// characters — otherwise /9.4.0abc/ would be treated as a version prefix.
const OFFICE_VERSION_PREFIX = /^\/\d+\.\d+\.\d+(?:[-.][\w.-]*)?\//;

function isOfficePath(url) {
    if (OFFICE_VERSION_PREFIX.test(url)) return true;
    return OFFICE_PROXY_PREFIXES.some(p => url === p || url.startsWith(p + '/')
        || url.startsWith(p + '?') || (p.endsWith('.ashx') && url.startsWith(p)));
}

const OFFICE_PROXY_PREFIXES = [
    '/web-apps',            // the editor application itself
    '/sdkjs',               // editing engine
    '/sdkjs-plugins',
    '/fonts',
    '/cache',               // rendered document pieces
    '/doc',                 // document sessions, including the co-authoring socket
    '/coauthoring',
    '/downloadas',
    '/ConvertService.ashx',
    '/FileUploader.ashx',
    '/healthcheck',
    '/dictionaries',
    '/themes'
];

/* HS256 JSON Web Token, hand-rolled to avoid adding a dependency. OnlyOffice
   accepts a standard JWT; the signature is what stops anyone who can reach the
   document server from asking it to open arbitrary files. */
function b64url(buf) {
    return Buffer.from(buf).toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function officeJwt(payload) {
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify(payload));
    const sig = b64url(crypto.createHmac('sha256', ONLYOFFICE_SECRET)
        .update(header + '.' + body).digest());
    return header + '.' + body + '.' + sig;
}
function officeJwtVerify(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const expect = b64url(crypto.createHmac('sha256', ONLYOFFICE_SECRET)
        .update(parts[0] + '.' + parts[1]).digest());
    // Constant-time compare, so a wrong signature leaks nothing by timing.
    const a = Buffer.from(parts[2]), b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try { return JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); }
    catch (e) { return null; }
}

/* One-time keys let OnlyOffice fetch a document without holding staff
   credentials. The document server is trusted to render, not to log in as a
   member of staff — so it gets a short-lived key scoped to a single file. */
const officeKeys = new Map();
function officeIssueKey(relPath) {
    const key = crypto.randomBytes(24).toString('hex');
    officeKeys.set(key, { relPath, expires: Date.now() + 12 * 60 * 60 * 1000 });
    // Housekeeping: drop anything expired rather than growing without bound.
    for (const [k, v] of officeKeys) if (v.expires < Date.now()) officeKeys.delete(k);
    return key;
}
function officeResolveKey(key) {
    const e = officeKeys.get(key);
    if (!e || e.expires < Date.now()) return null;
    return e.relPath;
}

/* PFA numbers its items on the FILENAME, not the folder — the whole visit folder
   is flat. So a second parser is needed:

     "Item 1 - PFA Classroom Information Form - FY 24-25.docx" -> Item1
     "Item 13 a) - Transition Letter to Kindergarten.docx"     -> Item13.A
     "Item 13 B) 2024-25 C of P - Behavior Plan.docx"          -> Item13.B
     "2025 PFA-Compliance-Checklist.pdf"                       -> null

   The sub-letter must be followed by a closing paren. Without that rule
   "Item 1 PFA - Waiting List.pdf" parses as Item1.P, because "PFA" begins with
   a letter in exactly the position a sub-item would occupy. */
function docItemNumberFromFile(fileName) {
    const name = String(fileName || '');
    // PFA loose files are "Item N ...". PI/CB loose files (filed by the in-app PI forms)
    // are "PI N ..." / "CB N ..." so they attribute to the PI checklist keys (PI5, CB2).
    const pi = name.match(/^\s*(PI|CB)\s*(\d+)(\.[A-Z](?:-[A-Z])?(?![A-Za-z]))?/i);
    if (pi) return pi[1].toUpperCase() + pi[2] + (pi[3] || '').toUpperCase();
    const m = name.match(/^\s*Item\s*(\d+)\s*(?:([A-Za-z])\s*\))?/i);
    if (!m) return null;
    return 'Item' + m[1] + (m[2] ? '.' + m[2].toUpperCase() : '');
}

/* Does this filename only name years BEFORE the visit folder's year?

   "Stale" means a copy carried forward from an earlier cycle and not refreshed. The old
   rule was "the filename names a year and it is not the folder's year", which counts a
   LATER year as stale too — and documents routinely name a later year: a DCFS licence
   is filed by its expiry, so "DCFS License 09.24.2027.pdf" was flagged "old year" in the
   2026 visit while being the current licence. That is not just a wrong label: the
   Documents page offers to bulk-archive everything flagged stale, so it was offering to
   archive the live licence.

   Now: stale only when the name carries a year and EVERY year in it is earlier than the
   folder's. A name that mentions any current-or-later year ("2025-2026", an expiry) is
   current. No year in the folder name (the living folder) means nothing is stale, as
   before. */
function docNameIsStale(fileName, yearFolder) {
    const fy = parseInt((String(yearFolder || '').match(/(20\d\d)/) || [])[1], 10);
    if (!fy) return false;
    const years = (String(fileName || '').match(/20\d\d/g) || []).map(Number);
    if (!years.length) return false;
    return !years.some(y => y >= fy);
}

/* Byte size for the index, so the page can tell a true duplicate (same size, same
   type) from two different documents with similar names. Best-effort: 0 when the
   stat fails, and 0 never matches as a duplicate on the client. */
function docFileSize(full) {
    try { return fs.statSync(full).size; } catch (e) { return 0; }
}

/* The newest monitoring-visit folder for a programme, so the library resolves even when
   the unversioned living folder has not been created on this machine yet. Matches both
   naming shapes in use — "PFA Monitoring Visit[ YYYY]" and "[YYYY ]PI Monitoring Visit".
   Prefers the living folder (no year); otherwise picks the highest year. Returns a folder
   name (relative to programFolder) or null when none exist. */
function newestVisitFolder(docRoot, programFolder) {
    const isPfa = programFolder === 'Preschool for All';
    const match = isPfa
        ? n => /^PFA Monitoring Visit\b/i.test(n)
        : n => /PI Monitoring Visit\s*$/i.test(n);
    const isLiving = isPfa
        ? n => /^PFA Monitoring Visit\s*$/i.test(n)
        : n => /^PI Monitoring Visit\s*$/i.test(n);
    const parent = path.join(docRoot, programFolder);
    let dirs = [];
    try {
        dirs = fs.readdirSync(parent, { withFileTypes: true })
            .filter(d => d.isDirectory() && match(d.name))
            .map(d => d.name);
    } catch (e) { return null; }
    if (!dirs.length) return null;
    // The living folder (no year) wins outright when it is present.
    const living = dirs.find(isLiving);
    if (living) return living;
    // Otherwise the highest trailing year.
    const yearOf = n => { const m = n.match(/(20\d\d)/); return m ? parseInt(m[1], 10) : 0; };
    return dirs.slice().sort((a, b) => yearOf(b) - yearOf(a))[0];
}

/* ── Document-library scan cache ─────────────────────────────────────────────
   indexYearFolder() and the weighted-eligibility scan each walk the document
   library on disk with synchronous fs.readdirSync, recursively. On the ISBE roster
   that walk is on the critical path (every roster render asks for the doc index,
   and the weighted-eligibility scan is in the init fetch), and it blocks the single
   Node thread. The library changes rarely — only when someone uploads or files a
   document — so re-walking it on every request, for every staff member and every
   render, is wasted work and the main reason the roster feels slow.

   A small in-memory cache with a short TTL fixes that: the first request after a
   change pays the walk, everyone else for the next few seconds gets the cached
   result instantly, and any write into the library clears it so a freshly filed
   document shows up at once. Keyed per (program, folder) / per scan so one program's
   result never serves another's. Cleared wholesale by invalidateDocCache() from the
   upload/save/sign handlers. */
const DOC_SCAN_TTL_MS = 20 * 1000;
const docScanCache = new Map();   // key -> { at: ms, value }
function docCacheGet(key) {
    const hit = docScanCache.get(key);
    if (hit && (Date.now() - hit.at) < DOC_SCAN_TTL_MS) return hit.value;
    return undefined;
}
function docCacheSet(key, value) {
    docScanCache.set(key, { at: Date.now(), value: value });
    return value;
}
// Called by anything that writes a file into the library (uploads, signed PDFs,
// filing). Blunt on purpose: a cleared cache just means the next read re-walks.
function invalidateDocCache() { docScanCache.clear(); }

// Walks a year's evidence folder and groups the files by item number. Cached for a
// few seconds (DOC_SCAN_TTL_MS) because the walk is synchronous and on the roster's
// critical path; invalidateDocCache() clears it the moment a document is filed.
function indexYearFolder(programFolder, yearFolder) {
    const cacheKey = 'idx\u0000' + programFolder + '\u0000' + yearFolder;
    const cached = docCacheGet(cacheKey);
    if (cached !== undefined) return cached;
    return docCacheSet(cacheKey, indexYearFolderUncached(programFolder, yearFolder));
}

function indexYearFolderUncached(programFolder, yearFolder) {
    const DOC_ROOT = findDocRoot();
    if (!DOC_ROOT) return { items: {}, childFiles: [], missing: true, noRoot: true };
    const base = path.join(DOC_ROOT, programFolder, yearFolder);
    const out = { items: {}, childFiles: [], missing: !fs.existsSync(base) };
    if (out.missing) {
        // List what IS there, so a naming difference is obvious rather than guessed at.
        const parent = path.join(DOC_ROOT, programFolder);
        try {
            if (fs.existsSync(parent)) {
                out.siblings = fs.readdirSync(parent, { withFileTypes: true })
                    .filter(d => d.isDirectory()).map(d => d.name);
            }
        } catch (e) { /* nothing more to report */ }
        return out;
    }
    /* PICC and PIQUET sit under the visit folder; tolerate either being absent.
       The '' pass picks up item folders left loose at the top level, but must
       skip the named sections themselves — otherwise PICC is treated as one
       giant item, every file is counted twice, and staleCount doubles. */
    const NAMED = ['PICC', 'PIQUET'];
    NAMED.concat(['']).forEach(section => {
        const dir = section ? path.join(base, section) : base;
        if (!fs.existsSync(dir)) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
        entries.filter(e => e.isDirectory()).forEach(d => {
            if (!section && NAMED.indexOf(d.name) !== -1) return;
            // Archived evidence is skipped everywhere, at every depth. Without this
            // an archived file would keep appearing in the list it was archived out
            // of, so archiving would look like it had done nothing.
            if (isArchiveFolder(d.name)) return;
            const files = [];
            const walk = p => {
                let kids = [];
                try { kids = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { return; }
                kids.forEach(k => {
                    const full = path.join(p, k.name);
                    if (k.isDirectory()) return isArchiveFolder(k.name) ? undefined : walk(full);
                    files.push({
                        name: k.name,
                        rel: path.relative(DOC_ROOT, full).replace(/\\/g, '/'),
                        // Filenames that still name an earlier year are the usual
                        // symptom of a folder copied forward and not refreshed.
                        stale: docNameIsStale(k.name, yearFolder),
                        size: docFileSize(full)
                    });
                });
            };
            walk(path.join(dir, d.name));
            if (isChildFileFolder(d.name)) {
                out.childFiles = files;
                out.childFolder = { name: d.name, owner: docOwner(d.name), count: files.length };
                return;
            }
            const num = docItemNumber(d.name);
            const key = num || d.name;
            if (!out.items[key]) out.items[key] = { item: num, folders: [], folderPaths: [], files: [], owner: '' };
            out.items[key].folders.push(d.name);
            // Relative path so the page can upload a signed copy back into this
            // exact folder without guessing at names.
            out.items[key].folderPaths.push(
                path.relative(DOC_ROOT, path.join(dir, d.name)).replace(/\\/g, '/'));
            out.items[key].owner = out.items[key].owner || docOwner(d.name);
            out.items[key].files = out.items[key].files.concat(files);
        });

        /* Loose files sitting directly in the visit folder. PFA keeps all its
           evidence this way, so without this pass the entire Preschool for All
           side indexes as nothing. Attributed by filename; anything that does
           not name an item (the checklist PDF, tables of contents, monitoring
           guides) is left out rather than filed under a guess. */
        entries.filter(e => e.isFile()).forEach(f => {
            const num = docItemNumberFromFile(f.name);
            if (!num) return;
            const full = path.join(dir, f.name);
            if (!out.items[num]) {
                out.items[num] = { item: num, folders: [], folderPaths: [], files: [], owner: '' };
                // PFA keeps these loose in the visit folder, so that is where a
                // signed copy belongs too.
                out.items[num].folderPaths.push(path.relative(DOC_ROOT, dir).replace(/\\/g, '/'));
            }
            out.items[num].files.push({
                name: f.name,
                rel: path.relative(DOC_ROOT, full).replace(/\\/g, '/'),
                stale: docNameIsStale(f.name, yearFolder),
                size: docFileSize(full)
            });
        });
    });
    return out;
}

// ── SilverSelfAssessments schema ──
// ExceleRate Silver wants one environment-rating self-assessment per classroom,
// with the instrument set by the ages served: ITERS-3 for infants, toddlers and
// twos, ECERS-3 for 3-5s, SACERS-U for school age. Tracked per room rather than
// per program because that is how the scoresheets are completed and submitted.
//
// Keyed on (RoomNumber, Instrument) so a 2-3 room that switches from ITERS-3 to
// ECERS-3 under the 75% rule keeps both records rather than overwriting one.
function silverAssessmentEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='SilverSelfAssessments')
    CREATE TABLE SilverSelfAssessments (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        RoomNumber NVARCHAR(20) NOT NULL,
        Instrument NVARCHAR(40) NOT NULL,
        CompletedDate NVARCHAR(20),
        UploadedDate NVARCHAR(20),
        EvidenceLink NVARCHAR(500),
        Notes NVARCHAR(MAX),
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
`;
}

// ── PasWorksheets schema ──
// The PAS self-assessment and its supporting worksheets are filled in across
// seven pages that each kept their answers in browser localStorage, under keys
// like pas_teaching_staff_quals_<classroom>. That meant the artifact being
// prepared for submission existed only in whichever browser typed it, could not
// be reviewed by anyone else, and vanished with a cleared cache.
//
// One row per (worksheet, scope). Scope is the classroom key for the per-room
// worksheets and empty for program-level ones. The answers are stored as the
// same JSON object the pages already build from their [data-field] inputs, so
// each page keeps its own shape and no schema change is needed to add a field.
function pasWorksheetEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='PasWorksheets')
    CREATE TABLE PasWorksheets (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        WorksheetKey NVARCHAR(60) NOT NULL,
        ScopeKey NVARCHAR(60) NOT NULL,
        Payload NVARCHAR(MAX),
        UpdatedBy NVARCHAR(200),
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
`;
}

/* ── WeeklyMenus schema ──
   One row per week. The menu is shared across the centre — whoever opens the page
   next must see what the kitchen actually planned — so the database is the record
   and the browser copy is only a safety net.

   Previously this DDL existed inline in the POST handler only, so a read against a
   database without the table failed and the page fell back to whatever was in that
   one browser. Shared here so both paths agree. */
function weeklyMenusEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='WeeklyMenus')
    CREATE TABLE WeeklyMenus (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        WeekKey NVARCHAR(20) NOT NULL UNIQUE,
        PfaData NVARCHAR(MAX),
        OtherData NVARCHAR(MAX),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
GO
`;
}

// ── SiteSettings schema ──
// Key/value store for facts that are true of the site regardless of school year:
// the DCFS license, ExceleRate level, and similar. Deliberately has no
// SchoolYear column, which is what distinguishes it from ProgramCompliance.
function siteSettingsEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='SiteSettings')
    CREATE TABLE SiteSettings (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        SettingKey NVARCHAR(60) NOT NULL UNIQUE,
        SettingValue NVARCHAR(MAX),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
`;
}

function complianceEnsureSQL() {
    return `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ProgramCompliance')
    CREATE TABLE ProgramCompliance (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        SchoolYear NVARCHAR(20) NOT NULL,
        FieldName NVARCHAR(${COMPLIANCE_FIELD_NAME_MAX}) NOT NULL,
        FieldValue NVARCHAR(MAX),
        UpdatedAt DATETIME DEFAULT GETDATE(),
        CONSTRAINT UQ_Compliance UNIQUE(SchoolYear, FieldName)
    );
IF EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='ProgramCompliance' AND COLUMN_NAME='FieldValue' AND CHARACTER_MAXIMUM_LENGTH <> -1)
    ALTER TABLE ProgramCompliance ALTER COLUMN FieldValue NVARCHAR(MAX);
`;
}

function docFormEnsureSQL(cfg) {
    const cols = cfg.columns.map(([name, type]) => `        ${name} ${type}`).join(',\n');
    let sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='${cfg.table}')
    CREATE TABLE ${cfg.table} (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        StudentId INT NOT NULL,
${cols},
        CreatedAt DATETIME DEFAULT GETDATE(),
        UpdatedAt DATETIME DEFAULT GETDATE()
    );
`;
    // Forward migration so fields added to the config later appear without manual DDL.
    for (const [name, type] of cfg.columns) {
        sql += `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='${cfg.table}' AND COLUMN_NAME='${name}') ALTER TABLE ${cfg.table} ADD ${name} ${type};\n`;
    }
    // Ends the batch, so the forward migration above is visible to the caller's
    // SELECT. The self-migrating column list is useless otherwise.
    sql += schoolYearColumnSQL(cfg.table);
    return sql;
}

/* -f 65001 sets sqlcmd's input AND output code page to UTF-8, and it matters in
   both directions. The script file below is written as UTF-8, so without this flag
   sqlcmd reads it in the console code page and any accented character in a name or
   a note is corrupted ON THE WAY IN; results come back mangled on the way out for
   the same reason. It also makes the JSON transport below possible at all, because
   a mis-decoded byte can produce a stray quote that breaks the JSON.
   ASCII is unaffected, UTF-8 being a superset of it. */
const SQLCMD_ENCODING = '-f 65001';

function runSQL(sql) {
    const tmp = path.join(__dirname, '_q.sql');
    fs.writeFileSync(tmp, sql, 'utf8');
    try {
        const out = execSync(`"C:\\Program Files\\Microsoft SQL Server\\Client SDK\\ODBC\\170\\Tools\\Binn\\sqlcmd.exe" -S ${DB_SERVER} -d ${DB_NAME} -E -s "|" -W -h -1 ${SQLCMD_ENCODING} -i "${tmp}"`,
            { encoding: 'utf8', shell: 'cmd.exe', maxBuffer: 64 * 1024 * 1024 });
        console.log('[SQL]', out.trim());
        /* sqlcmd exits 0 even when a statement inside the batch failed, unless -b is
           passed, and its error text goes to stdout rather than stderr. So execSync does
           not throw and this returned ok for a write that never happened. That is how
           'On file with Gateways' — 21 characters into an NVARCHAR(20) — produced
           {"success":true} while discarding the whole UPDATE it travelled in.

           Errors are surfaced rather than made fatal here. The ensure blocks run on every
           request and failing the request on anything they report would be a much wider
           change than this bug warrants; instead sqlError is returned alongside the data
           and the handlers that write user-entered values check it. Level 10 and below are
           informational, so only 11 and above count. */
        const msgs = [];
        const re = /^Msg (\d+), Level (\d+),[^\n]*\n(.*)$/gm;
        let m;
        while ((m = re.exec(out))) {
            if (parseInt(m[2], 10) >= 11) msgs.push(m[3].trim() + ' (Msg ' + m[1] + ')');
        }
        if (msgs.length) console.error('[SQL FAILED INSIDE BATCH]', msgs.join(' | '));
        return { ok: true, data: out, sqlError: msgs.length ? msgs.join('; ') : null };
    } catch (e) {
        console.error('[SQL ERR]', e.stderr || e.message);
        return { ok: false, error: e.stderr || e.message };
    } finally {
        try { fs.unlinkSync(tmp); } catch (_) {}
    }
}

/* ── Reading long or free text out of SQL ──────────────────────────────────
   sqlcmd's text output truncates any variable-length value at 256 characters by
   default. -y raises the limit but caps at 8000 and is mutually exclusive with
   BOTH -W and -h, which this invocation needs. So every value longer than 256
   characters came back cut off: a week's menu JSON, a PAS worksheet payload, a
   staff note. JSON.parse then threw and the endpoint answered {} — which the
   pages correctly read as "nothing has been saved". The data was in the database
   the whole time; only the read was broken, which is why saving appeared to work
   and then the entry appeared to vanish for everyone else.

   Rather than fight the display width, this carries the whole result set as JSON,
   sliced so that no single field can reach the limit:

     1. SQL builds the rows with FOR JSON PATH into one NVARCHAR(MAX).
     2. That string is emitted in fixed-size chunks, one row each, with a sentinel
        appended to every chunk — because -W strips trailing spaces and a slice
        boundary can fall inside a JSON string that genuinely ends with one.
     3. Node reassembles the chunks in order and parses once.

   Verified against SQL Server 2022 with embedded pipes, CRLFs, double quotes,
   backslashes, a 3000-character blob, accented characters and NULL. Values arrive
   correctly typed, so txCol()/txDecode() are unnecessary on this path — their
   whole purpose was surviving the pipe-delimited format. */
/* 60 rather than 200, and the reason is bytes against characters.

   SUBSTRING slices NVARCHAR by CHARACTER, but sqlcmd caps a variable-length column at 256
   and emits UTF-8 under -f 65001. An em-dash or a curly quote is one character and three
   bytes, so a 200-character chunk carrying enough of them exceeded the cap and was
   truncated — losing bytes from the middle of the JSON and breaking the parse for the
   entire endpoint, not merely the row that contained them. A staff note with a few dashes
   in it took down GET /api/staff on 9/10/2026.

   60 characters cannot exceed 256 bytes even if every one of them is a 4-byte character,
   which makes the read safe for any text rather than safe for the text we happen to have
   written so far. The cost is more rows out of sqlcmd, which is cheap; the alternative was
   sanitising what people are allowed to type, which is not. */
const LONG_TEXT_CHUNK = 60;
const LONG_TEXT_SENTINEL = '~';

function jsonChunkSQL(innerSelect) {
    /* CAST to INT because TOP rejects a non-integer, and CEILING returns numeric.
       DATALENGTH/2 rather than LEN, because LEN ignores trailing spaces and would
       drop them from the final chunk. sys.all_objects is only a row source, large
       enough to number the chunks of any payload realistically stored here. */
    /* ISNULL is essential: FOR JSON yields NULL for an empty result set, and a NULL
       here would print as the literal text "NULL", which then fails to parse and
       reports a server error for the ordinary case of "nothing saved yet". Coalesced
       to an empty string so no rows reads as no rows. */
    return `DECLARE @j NVARCHAR(MAX) = ISNULL((${innerSelect} FOR JSON PATH, INCLUDE_NULL_VALUES), N'');
SELECT c.Seq, SUBSTRING(@j, 1 + (c.Seq - 1) * ${LONG_TEXT_CHUNK}, ${LONG_TEXT_CHUNK}) + N'${LONG_TEXT_SENTINEL}'
FROM (
    SELECT TOP (CAST(CASE WHEN ISNULL(DATALENGTH(@j), 0) = 0 THEN 1
                          ELSE CEILING(DATALENGTH(@j) / 2.0 / ${LONG_TEXT_CHUNK}) END AS INT))
           ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS Seq
    FROM sys.all_objects
) c
ORDER BY c.Seq`;
}

/* Runs one SELECT and returns its rows as objects.

   `ensure` is any schema DDL that must run first. It is emitted as its own batch
   for the reason schoolYearColumnSQL() explains at length: a column added in the
   same batch as the statement that reads it is invisible to that statement, and
   the failure blocks the ALTER too.

   Returns { ok: true, rows: [...] } or { ok: false, error }. A caller MUST
   distinguish those two — answering with an empty result on failure is exactly
   the bug this replaces, because "no rows" and "could not read" then look
   identical to the page. */
function runSQLRows(innerSelect, ensure) {
    /* The payload is embedded in a scalar subquery, so a CTE or a leading ';' cannot
       compile there. Caught here rather than at the database, because the failure is
       otherwise invisible: sqlcmd exits 0, no chunk rows are produced, and the empty
       payload reads as a legitimate "no rows". /api/child-files shipped exactly that
       for eleven days and reported every uploaded document as missing. Fail loudly and
       name the fix instead. */
    const head = String(innerSelect || '').replace(/^\s+/, '').slice(0, 6).toUpperCase();
    if (head.startsWith(';') || head.startsWith('WITH')) {
        return { ok: false, error: 'runSQLRows cannot take a CTE or a leading ";" — '
            + 'it is embedded in a scalar subquery. Rewrite the CTE as a derived table.' };
    }

    const sql = (ensure || '') + 'SET NOCOUNT ON;\n' + jsonChunkSQL(innerSelect);
    const r = runSQL(sql);
    if (!r.ok) return { ok: false, error: r.error };

    const parts = [];
    r.data.split('\n').forEach(line => {
        const i = line.indexOf('|');
        if (i === -1) return;
        const seq = parseInt(line.slice(0, i).trim(), 10);
        if (!isFinite(seq) || seq < 1) return;
        // Strip the line ending and then the sentinel, and nothing else, so spaces
        // that belong to the data survive.
        let part = line.slice(i + 1).replace(/[\r\n]+$/, '');
        if (part.endsWith(LONG_TEXT_SENTINEL)) part = part.slice(0, -1);
        parts[seq - 1] = part;
    });

    // A hole means a chunk row went missing; parsing on would silently corrupt.
    const missing = [];
    for (let i = 0; i < parts.length; i++) if (parts[i] === undefined) missing.push(i + 1);
    if (missing.length) {
        return { ok: false, error: 'Incomplete result: chunk(s) ' + missing.join(',') + ' missing' };
    }

    const raw = parts.join('');
    /* An error inside the batch AND nothing parsed back is a failed read, not an empty
       table. runSQL deliberately returns ok:true with sqlError set so ensure-block noise
       cannot kill a request, and this function only checked ok — so a statement that
       failed to compile produced zero chunks and fell straight into the "no rows" branch
       below. That is the precise mechanism that made every child's uploaded ASQ/ASE look
       missing. Scoped to the no-chunks case on purpose: an endpoint that parses rows
       today keeps working exactly as it does now. */
    if (r.sqlError && !parts.length) {
        return { ok: false, error: r.sqlError };
    }
    // FOR JSON returns nothing at all for an empty result set.
    if (!raw.trim()) return { ok: true, rows: [] };
    try {
        const parsed = JSON.parse(raw);
        return { ok: true, rows: Array.isArray(parsed) ? parsed : [parsed] };
    } catch (e) {
        return { ok: false, error: 'Could not parse the result: ' + e.message };
    }
}

function parseRows(raw) {
    return raw.trim().split('\n')
        .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()))
        .map(l => {
            const vals = l.split('|').map(v => v.trim());
            const obj = {};
            COLS.forEach((c, i) => obj[c] = vals[i] ?? '');
            return obj;
        });
}

/* ── sqlcmd pipe-output parsing, one place ───────────────────────────────────
   runSQL() returns sqlcmd's text: one line per row, columns separated by " | ",
   plus noise lines ("rows affected", separator dashes, "Changed database", etc.).
   Nearly every route re-wrote the same filter+split, which is easy to get subtly
   wrong. These three helpers capture the two real strategies used across the file.

   sqlDataLines(raw): the data lines only, noise removed. The standard filter used
   almost everywhere. Use sqlIdLines when a free-text column may contain a newline
   (see below).

   sqlRows(raw, columns): data lines mapped to objects keyed by `columns`, in order.
   Missing trailing cells become ''.

   sqlCells(raw): data lines as arrays of trimmed cells (for callers that index by
   position, e.g. the reports builder).

   sqlIdLines / sqlIdRows: STRICTER — keep only lines that start with a numeric id
   (`^\s*\d+\s*\|`). Free-text columns (notes, addresses) can carry embedded newlines
   that sqlcmd prints as extra lines; anchoring on the leading id drops those stray
   continuation lines instead of turning them into bogus rows. Use these for the
   PreEnrollment / dev-plan / screening style tables. */
function sqlDataLines(raw) {
    return String(raw || '').trim().split('\n').filter(l =>
        l.trim() && l.includes('|')
        && !l.includes('rows affected')
        && !l.includes('Changed database')
        && !l.includes('Commands completed')
        && !/^[-|]+$/.test(l.trim()));
}
function sqlCells(raw) {
    return sqlDataLines(raw).map(l => l.split('|').map(x => x.trim()));
}

/* ── Projected attendance ────────────────────────────────────────────────────
   The regular rooms form ONE continuous age ladder, youngest room first, with ONE exception:
   PFA children go to Pre-School regardless of age. PFA is a program (the grant-funded
   preschool), not an age band, so a PFA child who is age-wise a two- or three-year-old still
   sits in Pre-School. So the seating runs in two passes:

     1. PFA-first pass — every PFA child is seated directly into Pre-School (room 6), up to
        its DCFS capacity, per day. PFA past capacity is Pre-School overflow.
     2. Age-ladder pass — everyone else (non-PFA) is pooled, sorted youngest-first, and
        seated up the ladder 1 → 2 → 3 → 4 → 5 → 7, spilling older children into Pre-School's
        REMAINING seats (the ones PFA did not take), then into overflow once Pre-School fills.

   The visible consequence, and the point of the rule: because the PFA "2s and 3s" are pulled
   up into Pre-School, the "2 & 3 Year Olds" room (7) shows the empty seats they would
   otherwise have filled.

   Who counts as PFA:
     · enrolled child  — PFA_PI_na = 'PFA'
     · waiting-list child — AgeGroup = '3-5' (the Pre-School program on the pre-enrollment form)

   Ladder order (RoomNumbers) from dimClassrooms (setup_classrooms.sql):
     1 Infant → 2 Infants/Toddlers → 3 Toddlers → 4 Toddlers/2yr → 5 2 Year Olds
       → 7 2 & 3 Year Olds → 6 Pre-School (also the PFA room)

   Before & Afterschool (room 8) is an ENTIRELY SEPARATE program: the ladder never spills
   into it and it never spills out. It simply shows its own children, filled youngest-first
   within itself. */
const PROJ_LADDER_ROOMS = [1, 2, 3, 4, 5, 7, 6];
const PROJ_PRESCHOOL_ROOM = 6;          // the last ladder room, and the PFA room
const PROJ_STANDALONE_ROOMS = [8];

/* The age ladder as UNITS, youngest-first. A child is assigned to ONE unit for the whole
   week and never changes units day to day; crossing out of a unit up the ladder is a
   permanent promotion. Two units are PAIRS of rooms that flex internally (a child may sit
   in either room of the pair on a given day — same age band, not a real move):
     • {1 Infant, 2 Infants/Toddlers}
     • {4 Toddlers/2yr, 5 2 Year Olds}
   The rest are singletons: 3 Toddlers, 7 2 & 3 Year Olds, 6 Pre-School (the PFA + last unit).
   Confirmed with the director (Oct 2026). */
const PROJ_LADDER_UNITS = [[1, 2], [3], [4, 5], [7], [6]];

/* Per-UNIT over-capacity tolerance for the projection (director's planning allowance — how
   far a unit may be seated OVER its combined DCFS capacity before a child overflows).
   Keyed by the unit's room numbers joined with '-'. Each entry:
     perDay  — how many children a unit may run over its combined daily capacity.
     maxDays — on how many distinct weekdays that over-fill is allowed (so a part-week rule
               can be expressed; use 5 to allow it every day, which is what a FULL-TIME extra
               child needs).
   Unlisted paired units fall back to the default below; singleton units get NO tolerance.
     • {1 Infant, 2 Infants/Toddlers}: the director confirmed (Oct 2026) this pair can run
       TWO over, every day — i.e. a second full-time child still fits in the projection.
     • {4 Toddlers/2yr, 5 2 Year Olds}: HARD CAPPED at 13 (no tolerance) — see PROJ_UNIT_OVER. */
const PROJ_PAIR_OVER_DEFAULT = { perDay: 1, maxDays: 2 };
const PROJ_UNIT_OVER = {
    '1-2': { perDay: 2, maxDays: 5 },
    // {4 Toddlers/2yr, 5 2 Year Olds}: HARD CAP at combined capacity (13) — no over-tolerance,
    // so this pair never seats more than 13 on a day; the 14th child overflows instead.
    '4-5': { perDay: 0, maxDays: 0 },
};

/* The display order of rooms, youngest-first — the SAME age ladder as PROJ_LADDER_ROOMS
   (plus Before & After last). RoomNumber alone sorts 6 (Pre-School) before 7 (2 & 3 Year
   Olds), which is the wrong age order, so every room-ordered query sorts by this CASE
   instead. `col` is the RoomNumber column reference (e.g. 'r.RoomNumber' where the table is
   aliased r, or plain 'RoomNumber' where it isn't). One definition, used by the attendance
   sidebars, the projection, AND the room roster, so they can never disagree. */
function roomAgeOrderSql(col) {
    return `CASE ${col} WHEN 1 THEN 1 WHEN 2 THEN 2 WHEN 3 THEN 3 WHEN 4 THEN 4 WHEN 5 THEN 5 WHEN 7 THEN 6 WHEN 6 THEN 7 WHEN 8 THEN 8 ELSE 99 END`;
}

// Parse a free-text "days requested" string into a 5-element [Mon..Fri] presence array.
// Handles "Monday, Wednesday", "M/W/F", "Full time", "5 days", blanks, etc. Anything that
// names no recognisable weekday (including "full time" and empties) is treated as all five
// days — the conservative capacity-planning assumption that a child needs every day.
function parseRequestedDays(text) {
    const s = String(text || '').toLowerCase();
    const days = [
        /\bmon(day)?\b|\bm\b|(^|[^a-z])m([^a-z]|$)/.test(s),
        /\btue(s|sday)?\b|\bt\b|(^|[^a-z])t([^a-z]|$)/.test(s),
        /\bwed(nesday)?\b|\bw\b|(^|[^a-z])w([^a-z]|$)/.test(s),
        /\bthu(r|rs|rsday)?\b|\bth\b/.test(s),
        /\bfri(day)?\b|\bf\b|(^|[^a-z])f([^a-z]|$)/.test(s),
    ];
    if (days.some(Boolean)) return days.map(d => d ? 1 : 0);
    return [1, 1, 1, 1, 1]; // full time / unspecified → every day
}

/* The UPPER bound of a room's AgeRange, in MONTHS. Used to decide the youngest room a
   child still "belongs" in (their home unit), so an older child is never seated below their
   age band when a younger room happens to have empty seats. Handles "0 - 12 Months",
   "8 - 20 Months", "18 - 36 Months", "3 to 5 yrs", "3 to 5 years", "5 to 12 yrs". If the
   range names years, the number is multiplied to months. Unparseable → Infinity (no ceiling,
   so it never wrongly excludes a child). */
function ageRangeMaxMonths(text) {
    const s = String(text || '').toLowerCase();
    const nums = (s.match(/\d+/g) || []).map(Number);
    if (!nums.length) return Infinity;
    const hi = Math.max.apply(null, nums);
    // "yr"/"year" anywhere means the numbers are years; otherwise months.
    return /\byr|\byear/.test(s) ? hi * 12 : hi;
}

/* Age key for youngest-first ordering. Smaller = younger. Prefers the birth date
   (a child born later is younger, so a larger date string sorts as older — we invert
   by returning the date's time so ascending = oldest; callers sort ascending by AGE so
   we return "days old"). We return an age in days: fewer days = younger = fills first.
   Falls back to DaysOld, then to +Infinity so an unknown age sorts last (treated oldest,
   so it is the first to be squeezed out rather than displacing a child with a known age). */
function ageInDays(birthDate, daysOldFallback) {
    const bd = String(birthDate || '').trim();
    if (bd) {
        const t = Date.parse(bd);
        if (!isNaN(t)) return Math.floor((Date.now() - t) / 86400000);
    }
    const d = parseInt(daysOldFallback, 10);
    if (!isNaN(d) && d > 0) return d;
    return Infinity;
}

/* Build the projected-attendance ROOM ALLOCATION the /api/reports endpoint returns.

   roomRows     : [[RoomNumber, Room, DCFSCapacity], ...]              (every room)
   enrolledRows : [[Id,First,Last,BirthDate,DaysOld,RoomNumber,Mon..Fri,Program], ...] (active)
   waitlistRows : [[Id,ChildName,BirthDate,AgeGroup,DaysRequested,Score], ...] (pending)

   Mock model: pool EVERY child (currently enrolled + waiting list) and treat them all as
   enrolled, then seat in TWO passes:
     1. PFA children (enrolled PFA_PI_na='PFA', or waitlist AgeGroup='3-5') go straight into
        Pre-School regardless of age, up to its DCFS capacity; the rest are Pre-School overflow.
     2. Everyone else is sorted youngest-first and seated down the age ladder
        (PROJ_LADDER_ROOMS) up to each room's DCFS capacity, PER DAY, using only the Pre-School
        seats PFA left free. When a room fills, older children spill into the next room down;
        "over capacity" only shows once Pre-School is full.
   Because PFA "2s and 3s" are pulled up into Pre-School, the 2 & 3 Year Olds room shows the
   empty seats they would otherwise have filled. Before & Afterschool (PROJ_STANDALONE_ROOMS)
   is a separate program, filled youngest-first within itself and never connected to the ladder.

   Returns ONE row PER ROOM (RoomNumber order), so the Projected Attendance page renders the
   same per-room sidebar + single chart as Actual Attendance:
     { roomNumber, room, capacity,
       occupancy:[5],   // projected children seated per weekday
       overflow:[5] }   // children the ladder cannot seat (last ladder room only) */
function buildProjectedAttendance(roomRows, enrolledRows, waitlistRows, excludeIds, scenario) {
    if (!Array.isArray(roomRows)) return [];

    // Index rooms by number.
    const roomByNum = {};
    roomRows.forEach(r => {
        const num = parseInt(r[0], 10);
        if (!num) return;
        roomByNum[num] = { roomNumber: num, room: r[1] || ('Room ' + num), capacity: parseInt(r[2], 10) || 0,
                           type: String(r[3] || '').trim(), maxMonths: ageRangeMaxMonths(r[4]) };
    });

    /* The age ladder, as a LOCAL copy so a what-if scenario can reshape it without touching
       the shared constant or the database. Normally this is PROJ_LADDER_UNITS. */
    let ladderUnits = PROJ_LADDER_UNITS.map(u => u.slice());

    /* SCENARIO "convert7toInfant" (the "Replace w/ Infant" button, Projected tab only):
       pretend the 2 & 3 Year Olds room (7) has been converted into a second INFANT room —
       identical to room 1 (PI, capacity 4, 0–12 months). Room 7 joins the youngest Infant
       unit and leaves its old standalone [7] position, so the children re-sort down the
       ladder as if that room were now for infants. Nothing is written; this only shapes
       this one projection response. */
    const infantScenario = (scenario === 'convert7toInfant' && roomByNum[7] && roomByNum[1]);
    if (infantScenario) {
        roomByNum[7] = {
            roomNumber: 7,
            room: roomByNum[1].room + ' (converted)',
            capacity: roomByNum[1].capacity,     // identical to room 1 (4)
            type: roomByNum[1].type,             // PI
            maxMonths: roomByNum[1].maxMonths,   // 0–12 months
        };
        // Room 7 is NOT part of the age ladder in this scenario — it is an OVERFLOW room that
        // only absorbs infants who do not fit the real infant rooms (1, 2). So drop it from
        // every ladder unit; a post-pass below relocates the lowest-enrolment infant overflow
        // into it, whole-week. This keeps the normal projection unchanged and the converted
        // room purely a release valve for over-capacity.
        ladderUnits = ladderUnits
            .map(u => u.filter(n => n !== 7))
            .filter(u => u.length);
    }

    /* Each ladder unit's AGE CEILING in months = the largest upper-bound across its rooms.
       A child whose age exceeds a unit's ceiling is too old for it and must start no lower
       than the first unit whose ceiling still includes them (their "home unit"). */
    const unitMaxMonths = ladderUnits.map(u =>
        Math.max.apply(null, u.map(n => (roomByNum[n] ? roomByNum[n].maxMonths : Infinity))));
    // The home unit for a child of `months`: the first (youngest) unit whose ceiling fits.
    // If the child is older than every unit's ceiling, home is the last unit (Pre-School).
    const homeUnitIndex = months => {
        if (!isFinite(months)) return 0;   // unknown age → start youngest, let it climb
        for (let u = 0; u < unitMaxMonths.length; u++) if (months <= unitMaxMonths[u]) return u;
        return unitMaxMonths.length - 1;
    };
    // The ladder-unit index that contains a given room number, or -1 if the room is not on
    // the ladder (e.g. a standalone room). Used to floor an enrolled child's home at the
    // unit they are ALREADY in, so the projection never demotes a child to a younger room.
    const unitIndexOfRoom = roomNum => {
        for (let u = 0; u < ladderUnits.length; u++) if (ladderUnits[u].indexOf(roomNum) !== -1) return u;
        return -1;
    };

    // Which rooms are "in scope" for the projection at all (the ladder + the standalones).
    const inScope = new Set([].concat(PROJ_LADDER_ROOMS, PROJ_STANDALONE_ROOMS));

    // Pool EVERY child — enrolled and waiting-list — into one list, all treated as enrolled.
    // Each child: { age, days:[5], pfa:bool }. A PFA child (enrolled PFA_PI_na='PFA', or
    // waiting-list AgeGroup='3-5') is seated in Pre-School regardless of age; everyone else
    // (except Before & After) feeds the youngest-first age ladder. Before & After is a
    // separate standalone program kept out of the ladder entirely.
    const ladderKids = [];      // non-PFA children who climb the age ladder
    const pfaKids = [];         // PFA children who go straight to Pre-School
    const standaloneKids = [];  // Before & After — its own program

    (Array.isArray(enrolledRows) ? enrolledRows : []).forEach(e => {
        const id = parseInt(e[0], 10) || 0;
        // Filter keys are namespaced ('e'+id enrolled, 'w'+id waitlist) so the two id
        // spaces never collide. Enrolled children are always seated (the roster filter
        // only toggles waitlist children), but the exclusion is honoured if ever sent.
        if (excludeIds && excludeIds.has('e' + id)) return;
        const roomNum = parseInt(e[5], 10);
        if (!inScope.has(roomNum)) return; // in a room the projection does not cover
        const prog = String(e[11] || '').trim().toUpperCase();
        const name = ((e[1] || '') + ' ' + (e[2] || '')).trim() || 'Child';
        const kid = {
            id: id,
            name: name,
            // Raw birth date kept so the client can show age in years/months/days; age (days)
            // is the youngest-first sort key.
            birthDate: String(e[3] || '').trim(),
            age: ageInDays(e[3], e[4]),
            days: [parseInt(e[6], 10) ? 1 : 0, parseInt(e[7], 10) ? 1 : 0, parseInt(e[8], 10) ? 1 : 0, parseInt(e[9], 10) ? 1 : 0, parseInt(e[10], 10) ? 1 : 0],
            source: 'enrolled',       // where this child comes from, for the roster view
            actualRoom: roomNum,      // the room the child is actually in now (for "moved" flag)
            // Whether this child counts toward a room's PI/PFA tally in the projection.
            pfaPi: (prog === 'PI' || prog === 'PFA'),
            // The specific program ('PI' / 'PFA' / '') so the sidebar can label a room by
            // the children it holds — e.g. 3 PI children in an INCCRA room reads "3 PI".
            program: (prog === 'PI' || prog === 'PFA') ? prog : '',
            // Starting unit for seating. An ENROLLED child STAYS in the unit they are already
            // in — the projection does not move an enrolled child out of their room by age; it
            // only promotes them up the ladder if that unit is actually FULL (the seating loop
            // climbs from `home` when the unit can't fit them). This keeps a child who has aged
            // past their room's band (e.g. a 3y8m child kept with the 2 Year Olds, perhaps for
            // a developmental reason) in that room while it still has space, rather than
            // promoting them away. Only when the child's current room is NOT on the ladder
            // (e.g. the 2 & 3 room removed in the infant scenario) do we fall back to the
            // age-based home so they still land somewhere sensible.
            home: (unitIndexOfRoom(roomNum) !== -1)
                ? unitIndexOfRoom(roomNum)
                : homeUnitIndex(ageInDays(e[3], e[4]) / 30.44),
        };
        if (PROJ_STANDALONE_ROOMS.indexOf(roomNum) !== -1) { standaloneKids.push(kid); return; }
        const isPFA = prog === 'PFA';
        (isPFA ? pfaKids : ladderKids).push(kid);
    });
    (Array.isArray(waitlistRows) ? waitlistRows : []).forEach(w => {
        const wid = parseInt(w[0], 10) || 0;
        // The roster filter is a list of WAITING-LIST children; a waitlist child is seated
        // only when their 'w'+id key is NOT excluded (i.e. the box is checked).
        if (excludeIds && excludeIds.has('w' + wid)) return;
        const group = String(w[3] || '').trim();
        // Before & After (AgeGroup 'ba') is standalone; the Pre-School program ('3-5') is PFA
        // and goes straight to Pre-School; everything else feeds the age ladder.
        // A waiting-list child has no PI/PFA designation yet UNLESS they applied for the PFA
        // preschool program ('3-5'), so only those count toward the PI/PFA tally.
        const isPFA = group === '3-5';
        const kid = {
            id: 'w' + wid,            // namespaced key for the roster filter
            name: (String(w[1] || '').trim() || 'Waiting-list child'),
            birthDate: String(w[2] || '').trim(),
            age: ageInDays(w[2], 0),
            days: parseRequestedDays(w[4]),
            source: 'waitlist',       // a pending pre-enrollment child, seated by requested days
            pfaPi: isPFA,
            // A waiting-list child's only program designation is PFA (applied for '3-5'); PI
            // is assigned at enrollment, so a non-PFA waitlist child has no program label yet.
            program: isPFA ? 'PFA' : '',
            home: homeUnitIndex(ageInDays(w[2], 0) / 30.44),
        };
        if (group === 'ba') { standaloneKids.push(kid); return; }
        (isPFA ? pfaKids : ladderKids).push(kid);
    });

    /* Build an empty per-room output object. */
    function makeRoomOut(n) {
        return { roomNumber: n, room: roomByNum[n].room, capacity: roomByNum[n].capacity,
                 type: roomByNum[n].type,
                 occupancy: [0, 0, 0, 0, 0], overflow: [0, 0, 0, 0, 0], pfaPi: [0, 0, 0, 0, 0],
                 roster: [] };
    }

    /* Seat children into an ordered list of UNITS, youngest-first, assigning each child to
       ONE unit for the WHOLE WEEK — no child ever changes units day to day. A unit is one
       or more rooms that flex internally (a child may sit in either room of a pair on a
       given day, which is not a real move), but crossing OUT of a unit up the ladder is a
       permanent promotion.

       Rules (confirmed with the director):
         • A child fits a unit only if, for EVERY day they attend, the unit still has a free
           seat that day (busiest-day check). Unit day-capacity = sum of its rooms' DCFS
           capacities minus any seats the PFA pass already took in that room.
         • Children are seated youngest-first; whoever cannot fit a unit is promoted to the
           next unit up the ladder — so the OLDEST are the ones pushed up, permanently.
         • The last unit absorbs the final overflow (charged to its last room's overflow[]).
       Within a unit, a seated child's day presence is placed into a specific room (fill the
       first room of the unit, spill into the next) so per-room occupancy and rosters render.

       units          : [[roomNum,...], ...]  ordered youngest-first
       preFilled      : per-room [5] seats already taken (PFA pass), subtracted from capacity
       preFilledPfaPi : per-room [5] PI/PFA already seated, added into a room's pfaPi tally */
    function seatUnits(units, kids, preFilled, preFilledPfaPi) {
        // Materialise every room in these units as an output object.
        const unitRooms = units.map(u => u.filter(n => roomByNum[n]));
        unitRooms.flat().forEach(n => { if (!roomsOut[n]) roomsOut[n] = makeRoomOut(n); });

        // Per-room running free seats, per day — capacity minus PFA pre-fill. Mutated as we seat.
        const freeByRoom = {};
        unitRooms.flat().forEach(n => {
            const taken = (preFilled && preFilled[n]) ? preFilled[n] : [0, 0, 0, 0, 0];
            freeByRoom[n] = [0, 1, 2, 3, 4].map(d => Math.max((roomByNum[n].capacity || 0) - (taken[d] || 0), 0));
            // Reflect PFA pre-fill into this room's shown occupancy + PI/PFA tally up front.
            const tp = (preFilledPfaPi && preFilledPfaPi[n]) ? preFilledPfaPi[n] : [0, 0, 0, 0, 0];
            for (let d = 0; d < 5; d++) { roomsOut[n].occupancy[d] += (taken[d] || 0); roomsOut[n].pfaPi[d] += (tp[d] || 0); }
        });

        /* PAIRED-UNIT overflow tolerance (director's rule): a PAIR of rooms may run a few
           children OVER its combined daily capacity, within a per-unit budget (PROJ_UNIT_OVER
           / PROJ_PAIR_OVER_DEFAULT): `perDay` extra children per day, on at most `maxDays`
           distinct weekdays. Singleton units and Pre-School get NO tolerance. Tracked per unit:
             overUsed[uIdx][d] — how many over-slots day d has spent so far (0..perDay).
             overDays[uIdx]    — how many distinct days have gone over at all (cap: maxDays). */
        const isPair = uIdx => unitRooms[uIdx].length > 1;
        // The tolerance for a unit: look up its room-set key, else the paired default, else none.
        // This applies in the infant scenario too — the infant pair (1,2) keeps its normal +2
        // over-tolerance, so it may run up to 2 over combined capacity (e.g. 10/8) BEFORE the
        // converted room is used. The converted room is a separate, later release valve driven
        // only by Pre-School pressure, not by removing the infant pair's tolerance.
        const overCfg = uIdx => {
            if (!isPair(uIdx)) return { perDay: 0, maxDays: 0 };
            const key = unitRooms[uIdx].join('-');
            return PROJ_UNIT_OVER[key] || PROJ_PAIR_OVER_DEFAULT;
        };
        const overUsed = unitRooms.map(() => [0, 0, 0, 0, 0]);
        const overDays = unitRooms.map(() => 0);

        /* Per-ROOM eligibility (finer than the per-unit rule). In the "convert7toInfant"
           scenario the converted room (7) is a PI-type infant room, but PI children are NOT
           allowed in it — so a PI kid may sit in the OTHER rooms of its unit (1, 2) but never
           in 7. Returns the rooms of a unit this child may actually take a seat in, in fill
           order (so room 7, pushed last, is still filled LAST for the children who may use it). */
        const roomAllowedForKid = (roomNum, kid) =>
            !(scenario === 'convert7toInfant' && roomNum === 7 && kid.program === 'PI');
        const eligibleRooms = (uIdx, kid) => unitRooms[uIdx].filter(n => roomAllowedForKid(n, kid));

        // Does unit u fit this child on EVERY day they attend (normal seat or an allowed over-slot)?
        const unitFits = (uIdx, kid) => {
            if (!unitRooms[uIdx].length) return false;
            const rooms = eligibleRooms(uIdx, kid);
            if (!rooms.length) return false;              // no room in this unit this kid may use
            const cfg = overCfg(uIdx);
            // Track, within THIS child's placement, the over-slots we'd tentatively spend so a
            // single child can't over-promise beyond the per-day or the whole-week budget.
            let wouldDays = overDays[uIdx];               // distinct over-days used so far
            const wouldUsed = overUsed[uIdx].slice();     // per-day over-count, mutated tentatively
            for (let d = 0; d < 5; d++) {
                if (!kid.days[d]) continue;
                let free = 0; rooms.forEach(n => { free += freeByRoom[n][d]; });
                if (free > 0) continue;                      // normal seat
                if (!cfg.perDay) return false;               // no tolerance (singleton) → no fit
                if (wouldUsed[d] >= cfg.perDay) return false;    // this day already at its +perDay cap
                if (wouldUsed[d] === 0 && wouldDays >= cfg.maxDays) return false;  // a NEW over-day beyond budget
                if (wouldUsed[d] === 0) wouldDays++;         // first over on this day uses an over-day
                wouldUsed[d]++;                              // tentatively spend one over-slot
            }
            return true;
        };

        // Place a seated child into the unit: each attending day takes a normal seat from the
        // first room with space, or (paired, within budget) a +1 over-seat in the fuller room.
        const placeInUnit = (uIdx, kid) => {
            // Only the rooms this child may use (per-room eligibility), in fill order — so the
            // converted infant room (7), pushed last, fills LAST, and never for a PI child.
            const rooms = eligibleRooms(uIdx, kid);
            // "Moved" = seated in a UNIT that does NOT contain the child's actual room. Shifting
            // between the two rooms of a paired unit is NOT a move (same unit), so it does not
            // flag. A waitlist child has no actualRoom, so they always read as moved (new).
            const moved = rooms.indexOf(kid.actualRoom) === -1;
            const perRoomDays = {};   // roomNum -> [5] days this child sits in THAT room
            for (let d = 0; d < 5; d++) {
                if (!kid.days[d]) continue;
                let n = rooms.find(rn => freeByRoom[rn][d] > 0);
                if (n != null) {
                    freeByRoom[n][d] = Math.max(freeByRoom[n][d] - 1, 0);
                } else {
                    // No normal seat — spend an over-slot (paired units only; unitFits guards this).
                    n = rooms[rooms.length - 1];             // put the extra in the pair's larger/last room
                    if (!overUsed[uIdx][d]) overDays[uIdx]++;   // first over on this day uses an over-day
                    overUsed[uIdx][d]++;                        // count the over-slot (may reach perDay)
                }
                const ro = roomsOut[n];
                ro.occupancy[d]++;
                if (kid.pfaPi) ro.pfaPi[d]++;
                (perRoomDays[n] = perRoomDays[n] || [0, 0, 0, 0, 0])[d] = 1;
            }
            Object.keys(perRoomDays).forEach(n => addRoster(roomsOut[n], kid, perRoomDays[n], false, moved));
        };

        // Charge an unseated child to the last unit's last room as overflow (whole week).
        // Also record the child (and the room charged) so a later pass can relocate it — the
        // infant scenario moves infant overflow into the converted room.
        const chargeOverflow = kid => {
            const lastRooms = unitRooms[unitRooms.length - 1] || [];
            const n = lastRooms[lastRooms.length - 1];
            if (!n) return;
            const ro = roomsOut[n];
            const moved = lastRooms.indexOf(kid.actualRoom) === -1;
            for (let d = 0; d < 5; d++) if (kid.days[d]) ro.overflow[d]++;
            const entry = addRoster(ro, kid, kid.days.map(x => x ? 1 : 0), true, moved);
            overflowKids.push({ kid: kid, room: n, rosterEntry: entry });
        };

        // One roster entry per child per room, with the days the child occupies THAT room.
        // `moved` is true only for a genuine cross-UNIT move (not a within-pair shift), so
        // the client highlights only real promotions, not pair flex.
        const addRoster = (ro, kid, inRoomDays, overflow, moved) => {
            const entry = { id: kid.id || 0, name: kid.name, birthDate: kid.birthDate || '',
                ageDays: kid.age, source: kid.source || 'enrolled', pfaPi: !!kid.pfaPi,
                program: kid.program || '', overflow: !!overflow, movedUnit: !!moved, days: inRoomDays };
            ro.roster.push(entry);
            return entry;
        };

        // Seat youngest-first. A child starts at their HOME unit (the youngest unit their
        // age still belongs in) and climbs UP the ladder to the first unit that fits every
        // day they attend — so an older child is never seated below their age band. PI children
        // promote up the ladder like anyone else. (The ONLY program-based limit is per-room, in
        // the convert-to-infant scenario: PI children are kept out of the converted room, which
        // unitFits/placeInUnit enforce via eligibleRooms.) Only if NO unit from home upward has
        // room do we fall back DOWN below home into any open seat; failing that, overflow.
        // NOTE on the infant scenario: an infant who cannot fit the infant rooms STILL climbs
        // the ladder into any real room with space (Toddlers/2s, etc.). The converted room is
        // the LAST resort — only infants that overflow the ENTIRE ladder are relocated into it
        // by the post-pass. So the climb below is unchanged by the scenario.
        kids.slice().sort((a, b) => a.age - b.age).forEach(kid => {
            const home = Math.min(Math.max(kid.home || 0, 0), unitRooms.length - 1);
            let placed = false;
            for (let u = home; u < unitRooms.length; u++) {
                if (unitFits(u, kid)) { placeInUnit(u, kid); placed = true; break; }
            }
            if (!placed) {   // last resort: any unit below home with a free seat
                for (let u = home - 1; u >= 0; u--) {
                    if (unitFits(u, kid)) { placeInUnit(u, kid); placed = true; break; }
                }
            }
            if (!placed) chargeOverflow(kid);
        });

        unitRooms.flat().forEach(n => roomsOut[n].roster.sort((a, b) => a.ageDays - b.ageDays));
    }

    /* SHORT-CIRCUIT: when the waiting list is cleared (no waitlist child is seated), the
       projection must equal the ACTUAL arrangement exactly — every enrolled child shown in
       the room they are really in, no re-seating. The youngest-first unit logic below only
       runs once at least one waiting-list child is selected (then it may bump/promote). */
    const anyWaitlist = [].concat(ladderKids, pfaKids, standaloneKids).some(k => k.source === 'waitlist');
    // A what-if scenario reshapes the ladder, so it MUST re-seat even with the waitlist clear —
    // re-sorting the children is the whole point. Only short-circuit in the normal (no-scenario)
    // case when nothing from the waitlist is seated.
    if (!anyWaitlist && !scenario) {
        const out = {};
        [].concat(ladderKids, pfaKids, standaloneKids).forEach(kid => {
            const n = parseInt(kid.actualRoom, 10);
            if (!roomByNum[n]) return;   // room not in scope / unknown
            if (!out[n]) out[n] = makeRoomOut(n);
            const ro = out[n];
            const days = (kid.days || [1, 1, 1, 1, 1]).map(x => x ? 1 : 0);
            for (let d = 0; d < 5; d++) { if (days[d]) { ro.occupancy[d]++; if (kid.pfaPi) ro.pfaPi[d]++; } }
            ro.roster.push({ id: kid.id || 0, name: kid.name, birthDate: kid.birthDate || '',
                ageDays: kid.age, source: 'enrolled', pfaPi: !!kid.pfaPi, program: kid.program || '',
                overflow: false, movedUnit: false, days: days });
        });
        Object.values(out).forEach(r => r.roster.sort((a, b) => a.ageDays - b.ageDays));
        return roomRows.map(r => parseInt(r[0], 10)).filter(num => out[num]).map(num => out[num]);
    }

    // Pass 1 — PFA children fill Pre-School regardless of age. Anything past Pre-School's
    // capacity is Pre-School overflow. Record how many PFA seats each day consumes so the
    // ladder pass only sees the remainder.
    const preschool = roomByNum[PROJ_PRESCHOOL_ROOM];
    const pfaFilled = { [PROJ_PRESCHOOL_ROOM]: [0, 0, 0, 0, 0] };
    // Of the PFA children seated in Pre-School, how many count toward its PI/PFA tally
    // (all of them — PFA is a PI/PFA program), tracked per day so the ladder pass can add it in.
    const pfaFilledPfaPi = { [PROJ_PRESCHOOL_ROOM]: [0, 0, 0, 0, 0] };
    let pfaOverflow = [0, 0, 0, 0, 0];
    // Per PFA child, the days it actually OCCUPIES Pre-School (seated) and the days it
    // overflowed, so the Pre-School roster shows each child's true in-room days — not its
    // global attendance — and the per-day peak the UI computes matches the seated bars.
    const pfaRoomDays = new Map();   // kid -> { days:[5] seated here, over:[5] overflowed }
    const pfaRoomDaysFor = k => {
        let e = pfaRoomDays.get(k);
        if (!e) { e = { days: [0, 0, 0, 0, 0], over: [0, 0, 0, 0, 0] }; pfaRoomDays.set(k, e); }
        return e;
    };
    if (preschool) {
        for (let d = 0; d < 5; d++) {
            let seated = 0, seatedPfaPi = 0;
            pfaKids.forEach(k => {
                if (!k.days[d]) return;
                if (seated < preschool.capacity) {
                    seated++; if (k.pfaPi) seatedPfaPi++;
                    pfaRoomDaysFor(k).days[d] = 1;
                } else {
                    pfaOverflow[d]++;
                    pfaRoomDaysFor(k).over[d] = 1;
                }
            });
            pfaFilled[PROJ_PRESCHOOL_ROOM][d] = seated;
            pfaFilledPfaPi[PROJ_PRESCHOOL_ROOM][d] = seatedPfaPi;
        }
    } else {
        // No Pre-School room defined — fall back to letting PFA kids climb the ladder.
        pfaKids.forEach(k => ladderKids.push(k));
    }

    const roomsOut = {};
    // Children the ladder could not seat at all (whole-week overflow), recorded so the infant
    // scenario's post-pass can relocate the infant-aged ones into the converted room.
    const overflowKids = [];
    // Pass 2 — the age ladder seats everyone youngest-first by UNIT (whole-week placement,
    // paired rooms flex internally), using only the Pre-School seats the PFA pass left free.
    if (!infantScenario) {
        // Normal projection: seat the ladder exactly once (unchanged behaviour).
        seatUnits(ladderUnits, ladderKids, pfaFilled, pfaFilledPfaPi);
    } else {
        /* INFANT SCENARIO relief loop — the converted "Infant (converted)" room (7, capacity 4,
           no PI children) is a RELEASE VALVE that activates ONLY to keep Pre-School (room 6)
           from exceeding a hard limit of 19 children on any single weekday.

           Room 7 is already off the ladder, so children who would have been in 2 & 3 climb into
           Pre-School. If that pushes Pre-School's per-day demand (seated + overflow) over 19, we
           pin the YOUNGEST non-PI ladder child whole-week into room 7 and RE-RUN the whole ladder
           seating from scratch. Pinning a young child at the bottom opens a seat that cascades up
           the ladder and lowers Pre-School's peak. We repeat until Pre-School peak demand ≤ 19,
           the converted room is full (4), or no more eligible (non-PI) children remain to pin. */
        const cap7 = roomByNum[7].capacity || 0;        // 4
        const LIMIT = 19;                               // Pre-School hard per-day limit
        const pinnedToConverted = new Set();            // ids of children held whole-week in room 7

        // Seat the ladder once, with pinned children EXCLUDED from the ladder and placed
        // whole-week directly into room 7. Resets the cumulative seating state first so the
        // helper can be called repeatedly without double-counting. roomsOut/overflowKids are
        // const; mutate their contents, never reassign.
        const seatLadderWithPins = () => {
            Object.keys(roomsOut).forEach(k => delete roomsOut[k]);
            overflowKids.length = 0;
            const laddered = ladderKids.filter(k => !pinnedToConverted.has(k.id));
            seatUnits(ladderUnits, laddered, pfaFilled, pfaFilledPfaPi);
            // Directly place each pinned child whole-week into room 7.
            if (pinnedToConverted.size) {
                if (!roomsOut[7]) roomsOut[7] = makeRoomOut(7);
                const r7 = roomsOut[7];
                ladderKids
                    .filter(k => pinnedToConverted.has(k.id))
                    .sort((a, b) => a.age - b.age)
                    .forEach(kid => {
                        const days = kid.days.map(x => x ? 1 : 0);
                        for (let d = 0; d < 5; d++) if (days[d]) { r7.occupancy[d]++; if (kid.pfaPi) r7.pfaPi[d]++; }
                        // "moved" since room 7 is not the child's actual room.
                        r7.roster.push({ id: kid.id || 0, name: kid.name, birthDate: kid.birthDate || '',
                            ageDays: kid.age, source: kid.source || 'enrolled', pfaPi: !!kid.pfaPi,
                            program: kid.program || '', overflow: false, movedUnit: true, days: days });
                    });
                r7.roster.sort((a, b) => a.ageDays - b.ageDays);
            }
        };

        // Pre-School's peak per-day DEMAND = max over weekdays of (seated occupancy + overflow),
        // because overflow children are ones Pre-School could not seat — they are still demand.
        const preschoolPeak = () => {
            const ps = roomsOut[PROJ_PRESCHOOL_ROOM];
            if (!ps) return 0;
            let peak = 0;
            for (let d = 0; d < 5; d++) peak = Math.max(peak, (ps.occupancy[d] || 0) + (ps.overflow[d] || 0));
            return peak;
        };

        // Initial seating (no pins), then relieve iteratively. Cap iterations at room 7's
        // capacity so the loop can never run away.
        seatLadderWithPins();
        for (let iter = 0; iter < cap7; iter++) {
            if (preschoolPeak() <= LIMIT) break;              // Pre-School within its limit
            if (pinnedToConverted.size >= cap7) break;        // converted room full
            // Youngest non-PI ladder child not already pinned.
            const candidate = ladderKids
                .filter(k => k.program !== 'PI' && !pinnedToConverted.has(k.id))
                .sort((a, b) => a.age - b.age)[0];
            if (!candidate) break;                            // no one left to pin
            pinnedToConverted.add(candidate.id);
            seatLadderWithPins();
        }
    }

    // Fold PFA overflow into Pre-School's overflow (both are "couldn't be seated in Pre-School"),
    // and add the PFA children to the Pre-School roster so it shows everyone it holds.
    if (roomsOut[PROJ_PRESCHOOL_ROOM]) {
        const ps = roomsOut[PROJ_PRESCHOOL_ROOM];
        for (let d = 0; d < 5; d++) ps.overflow[d] += pfaOverflow[d];
        // Add each PFA child once, with the days it actually occupied Pre-School (seated days).
        // A child seated some days and overflowed others shows its seated days and is flagged
        // overflow; a child that only ever overflowed shows no in-room days but is listed so
        // the capacity pressure is visible.
        pfaRoomDays.forEach((rd, k) => {
            const seatedDays = rd.days;
            const everOverflowed = rd.over.some(Boolean);
            ps.roster.push({ id: k.id || 0, name: k.name, birthDate: k.birthDate || '', ageDays: k.age,
                source: k.source || 'enrolled', pfaPi: !!k.pfaPi, program: k.program || '',
                overflow: everOverflowed, days: seatedDays.map(x => x ? 1 : 0) });
        });
        ps.roster.sort((a, b) => a.ageDays - b.ageDays);
    }
    // Before & Afterschool — its own standalone unit, seated whole-week within itself.
    seatUnits([PROJ_STANDALONE_ROOMS], standaloneKids);

    // One row per room, in the same order roomRows (projRooms) arrived — now the
    // youngest-first age ladder, so 2 & 3 Year Olds sits before Pre-School — mirroring
    // byRoomDaily's per-room layout.
    return roomRows
        .map(r => parseInt(r[0], 10))
        .filter(num => roomsOut[num])
        .map(num => roomsOut[num]);
}

/* Build the ACTUAL per-room roster: the children currently assigned to each room, with
   their age, so the client can show actual-vs-projected side by side. One row per room in
   the SAME youngest-first order the projection uses (roomRows = projRooms), each with a
   roster:[{name, birthDate, ageDays, pfaPi}] sorted youngest-first.

   roomRows     : [[RoomNumber, Room, DCFSCapacity, Type], ...]
   enrolledRows : [[Id,First,Last,BirthDate,DaysOld,RoomNumber,Mon..Fri,Program], ...] */
function buildActualRoster(roomRows, enrolledRows) {
    if (!Array.isArray(roomRows)) return [];
    const byNum = {};
    roomRows.forEach(r => {
        const num = parseInt(r[0], 10);
        if (!num) return;
        byNum[num] = { roomNumber: num, room: r[1] || ('Room ' + num), roster: [] };
    });
    (Array.isArray(enrolledRows) ? enrolledRows : []).forEach(e => {
        const num = parseInt(e[5], 10);
        if (!byNum[num]) return; // child in a room not in the list (or unassigned)
        const prog = String(e[11] || '').trim().toUpperCase();
        byNum[num].roster.push({
            id: parseInt(e[0], 10) || 0,
            name: (((e[1] || '') + ' ' + (e[2] || '')).trim() || 'Child'),
            birthDate: String(e[3] || '').trim(),
            ageDays: ageInDays(e[3], e[4]),
            pfaPi: (prog === 'PI' || prog === 'PFA'),
            program: (prog === 'PI' || prog === 'PFA') ? prog : '',
            days: [parseInt(e[6], 10) ? 1 : 0, parseInt(e[7], 10) ? 1 : 0, parseInt(e[8], 10) ? 1 : 0, parseInt(e[9], 10) ? 1 : 0, parseInt(e[10], 10) ? 1 : 0],
            // Room name + start date for the roster filter list.
            room: byNum[num].room,
            startDate: String(e[12] || '').trim(),
        });
    });
    Object.values(byNum).forEach(r => r.roster.sort((a, b) => a.ageDays - b.ageDays));
    return roomRows.map(r => parseInt(r[0], 10)).filter(num => byNum[num]).map(num => byNum[num]);
}
function sqlRows(raw, columns) {
    return sqlCells(raw).map(v => {
        const o = {};
        // sqlcmd prints a SQL NULL as the literal token "NULL". Columns selected
        // without an ISNULL(...) wrapper therefore reach the client as the STRING
        // "NULL", which is truthy - so a child with no Birth_date/Start_Date showed
        // "born NULL" / "enrolled NULL" on the My Classroom card (and similar dates
        // elsewhere). Normalise the bare NULL token to '' here, at the one place every
        // /api/students-style row is built, so no page ever has to guard for it.
        columns.forEach((c, i) => {
            const cell = v[i];
            o[c] = (cell === undefined || cell === 'NULL') ? '' : cell;
        });
        return o;
    });
}
/* ── Who teaches a room ───────────────────────────────────────────────────────
   ONE source of truth: the Staff rows that link to the room. Staff.RoomNumber is
   the first slot, Staff.SecondaryRoomNumber the second. That is what the staff card
   and the room editor write, and it is the only thing anything reads.

   There used to be a second copy — dimClassrooms.TeacherDescription, hand-typed free
   text — and the two drifted badly: room 3 still read "Megan / New Teacher" long after
   Lindsey took it, and room 5 "Janelle / Renee" when Molly had it. That text printed on
   parent permission slips and the PFA/PI forms, so the drift reached documents families
   sign. Keeping the copy in step needed a trigger-like UPDATE on every save plus a
   repair script; it is gone. Nothing reads or writes that column now. The column itself
   is left in the table, orphaned, because dropping it buys nothing and costs a
   migration.

   Format: FIRST names joined with ' / ', which is how the old captions read, so
   nothing downstream looks different. Everyone linked is listed, not just two — some
   rooms genuinely have three (room 8 has long read "Pam / Jeremy / Sara").

   Call roomTeacherCaptions() once and reuse the map; it costs one query. */
function roomTeacherCaptions() {
    const st = runSQLRows(
        "SELECT Id, ISNULL(Name,'') AS Name, ISNULL(RoomNumber,0) AS RoomNumber,"
        + " ISNULL(SecondaryRoomNumber,0) AS SecondaryRoomNumber"
        + " FROM Staff WHERE ISNULL(Active,1)=1");
    /* A failed read is reported, never papered over. With no stored column to fall back
       to there is nothing to show but a blank teacher name, and a blank name on a
       document handed to a parent must not pass for an answer (see sql-reads.md). The
       callers turn this into an error the page can show. */
    if (!st.ok) {
        console.error('[ROOMS] could not read the staff room links:', st.error);
        return { ok: false, error: st.error, byRoom: {} };
    }

    const prim = {}, sec = {};
    st.rows.forEach(s => {
        if (!String(s.Name || '').trim()) return;
        const p = parseInt(s.RoomNumber, 10) || 0;
        const q = parseInt(s.SecondaryRoomNumber, 10) || 0;
        if (p) (prim[p] = prim[p] || []).push(s);
        if (q) (sec[q] = sec[q] || []).push(s);
    });
    const first = s => String(s.Name || '').trim().split(/\s+/)[0] || '';
    // By staff Id within each slot group: deterministic, so the order cannot shuffle
    // between two reads of the same data.
    const byId = (a, b) => (parseInt(a.Id, 10) || 0) - (parseInt(b.Id, 10) || 0);

    const byRoom = {};
    Object.keys(prim).concat(Object.keys(sec)).forEach(key => {
        const rn = parseInt(key, 10) || 0;
        if (!rn || byRoom[rn]) return;
        const list = [];
        const seen = {};
        /* First-slot holders, then second-slot, deduped by id: one person can hold both
           links to the same room (the editor sets one slot without clearing the other)
           and must not be listed twice. */
        (prim[rn] || []).slice().sort(byId)
            .concat((sec[rn] || []).slice().sort(byId))
            .forEach(s => {
                const id = parseInt(s.Id, 10) || 0;
                if (!id || seen[id]) return;
                seen[id] = 1;
                list.push(s);
            });
        byRoom[rn] = {
            caption: list.map(first).join(' / '),
            // Only the first two: the room editor has two slots and pre-selects by id.
            teacher1Id: list[0] ? (parseInt(list[0].Id, 10) || 0) : 0,
            teacher2Id: list[1] ? (parseInt(list[1].Id, 10) || 0) : 0,
        };
    });
    return { ok: true, error: null, byRoom: byRoom };
}

/* Fill TeacherDescription / Teacher1Id / Teacher2Id on room rows from that one source.
   A room with nobody linked gets an empty caption, which is the truth: it says "no
   teacher is assigned to this room", and the fix is on a staff card. */
function applyRoomTeachers(rooms, captions) {
    (rooms || []).forEach(r => {
        const t = captions.byRoom[parseInt(r.RoomNumber, 10) || 0] || null;
        r.TeacherDescription = t ? t.caption : '';
        r.Teacher1Id = t ? t.teacher1Id : 0;
        r.Teacher2Id = t ? t.teacher2Id : 0;
    });
    return rooms;
}
/* A failed read must never answer "there is nothing here."

   runSQL deliberately reports a batch error as ok:true with sqlError set, so that the
   ensure blocks running on every request cannot kill a response. The cost: a SELECT that
   fails leaves its error text where the rows should be, sqlDataLines drops every line of
   it (error text has no '|'), and the handler sends HTTP 200 [] — which is
   indistinguishable from "no children are enrolled". That exact shape cost eleven days
   in Oct 2026 on /api/child-files, and it is the first thing to rule out whenever a page
   goes blank: the database had every row the whole time.

   Rows parsed, or no error: fine. An error AND nothing parsed: say so, loudly, with the
   database's own message. Returns null when the read is sound, else the error text.

   Pass this the rows you are about to send, from any handler whose empty answer a page
   would render as missing data. */
function readFault(r, rows, what) {
    if (!r.sqlError) return null;
    // An ensure block can report a harmless error beside a perfectly good result; only
    // the combination of an error and no rows is a failed read.
    if (rows && rows.length) return null;
    console.error('[READ FAULT]', (what || 'read') + ': SQL error with an empty result —',
        r.sqlError);
    return r.sqlError;
}
function sqlIdLines(raw) {
    return String(raw || '').trim().split('\n').filter(l => /^\s*\d+\s*\|/.test(l));
}
function sqlIdRows(raw, columns) {
    return sqlIdLines(raw).map(l => {
        const v = l.split('|').map(x => x.trim());
        const o = {};
        columns.forEach((c, i) => { o[c] = v[i] !== undefined ? v[i] : ''; });
        return o;
    });
}

function sendJSON(res, status, body) {
    /* no-store on every API response. Without it the browser is free to cache a GET like
       /api/reports, which produced a page showing fresh HTML but stale data — e.g. the
       attendance sidebar kept showing the old room names/capacities after the database was
       already updated, because the JSON came from the browser cache, not the server. API
       data is live and cheap on a local network, so it should never be reused blindly. */
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
    });
    res.end(JSON.stringify(body));
}

/* ── Enrollment history (roster on any given day) — see enrollment-history.js ──
   Each save that can change a child's Active flag, room, days or program takes a
   snapshot before and writes the differences after. The save always happens first,
   so a history failure can never block or undo it. */
const EH = require('./enrollment-history.js');
const history = EH({ runSQL, runSQLRows, esc });

/* The monitors' FY27 CB-FCCH Enrollment Spreadsheet, filled in from our records. See
   pi-enrollment-sheet.js. The blank template is committed in Internal/templates/. */
/* Families: parents/guardians, the household address and the risk answers, held once per
   family and read by everything that needs them. See family-data.js. */
const family = require('./family-data.js')({ runSQL, runSQLRows, esc, parseLooseDate: EH.parseLooseDate, PI_INTERVIEW_ORDER,
    suggestRiskAnswers });
/* After a Parent Interview or permission slip is saved: fill the family record's blanks
   from it. The form is already saved, so a failure here is logged loudly and reported in
   the response, never turned into a failed save. */
function fillFamilyFromForm(studentId, form, by) {
    let out;
    try { out = family.fillFromForms(studentId, form, by); }
    catch (err) { out = { ok: false, error: err.message }; }
    if (!out || !out.ok) console.error('[FAMILY] could not fill the family record from the ' + form + ' for child ' + studentId + ': ' + ((out && out.error) || 'unknown error'));
    return out;
}

const piEnrollmentSheet = require('./pi-enrollment-sheet.js')({
    runSQL, runSQLRows, esc, history, EH, parentInterviewEnsureSQL, PI_INTERVIEW_ORDER, family,
    templatePath: path.join(__dirname, 'templates', require('./pi-enrollment-sheet.js').TEMPLATE_FILE)
});

/* Personnel Activity, filled from the staff scheduler (FY 2026-27 on). See personnel-sync.js. */
const personnelSync = require('./personnel-sync.js')({ runSQL, runSQLRows, esc });
/* The monthly Personnel Activity Reports (signed by the employee and an authorised representative). */
const personnelReports = require('./personnel-reports.js')({ runSQL, runSQLRows, esc, buildFormPdf, jpegSize, findDocRoot, invalidateDocCache,
    sync: personnelSync, staffFileLinksEnsureSQL, STAFF_ROOT: STAFF_DOC_ROOT_FOLDER });
personnelSync.setLockProvider(personnelReports.lockedSet);

/* Who made this change, for ChangedBy. A signed-in staff member by login name; the
   shared password as itself. Never throws. */
function actorLabel(req) {
    try {
        const a = resolveActor(req);
        if (!a) return 'unknown';
        if (a.director) return 'shared password';
        const id = parseInt(a.staffId, 10);
        const r = runSQLRows(`SELECT ISNULL(LoginName,'') AS LoginName FROM Staff WHERE Id=${id}`);
        return (r.ok && r.rows[0] && r.rows[0].LoginName) || ('staff #' + id);
    } catch (e) { return 'unknown'; }
}

/* A "last day attended" sent with a save. Absent is fine (null); anything present must
   be a real date that is not in the future. Returns { ok, value } or { ok:false, error }. */
function readLastDay(v) {
    if (v === undefined || v === null || v === '') return { ok: true, value: null };
    if (!EH.isIsoDate(String(v))) return { ok: false, error: 'Last day attended must be a date (YYYY-MM-DD).' };
    if (String(v) > EH.localToday()) return { ok: false, error: 'Last day attended cannot be in the future.' };
    return { ok: true, value: String(v) };
}

function readBody(req, cb) {
    let b = '';
    req.on('data', c => b += c);
    req.on('end', () => { try { cb(null, JSON.parse(b)); } catch (e) { cb(e); } });
}

const server = http.createServer((req, res) => {
    /* If HTTPS is available, redirect HTTP to HTTPS — except for ACME challenges,
       and except for the two endpoints the local document server calls. It does
       not follow redirects, so redirecting those reads to it as a failed
       download. That traffic stays on the machine, so plain HTTP is fine. */
    if (sslOptions && !req.url.startsWith('/.well-known/acme-challenge')
        && !OFFICE_NO_REDIRECT.some(p => req.url.startsWith(p))) {
        const host = (req.headers.host || '').split(':')[0];
        res.writeHead(301, { 'Location': `https://${host}${req.url}` });
        return res.end();
    }
    handleRequest(req, res);
});

/* HTTPS server.

   The HSTS header is what stops the staff sign-in fault recurring. An http://
   bookmark still reaches the 301 above, but a browser drops the Authorization
   header when following a redirect that changes scheme, so the credential check
   arrived with nothing attached and the server answered 401 — the right password
   reported as wrong. Once a browser has seen this header it rewrites http:// to
   https:// on its own, before the request leaves the machine, so the credential
   never has a redirect to be stripped by. The guard in auth.js covers the first
   visit, before this header has been cached; this covers every visit after.

   No includeSubDomains and no preload. Everything we serve is on the apex, so
   subdomains would be a promise about hosts that do not exist, and preloading is
   difficult to reverse. max-age is six months, which browsers honour and refresh
   on each visit. The tradeoff to know about: for that window browsers will refuse
   to fall back to plain HTTP for this host, so a lapsed certificate becomes a
   hard outage rather than an insecure page. Let's Encrypt renews automatically,
   so the exposure is a renewal failure going unnoticed. */
let httpsServer = null;
if (sslOptions) {
    httpsServer = https.createServer(sslOptions, (req, res) => {
        res.setHeader('Strict-Transport-Security', 'max-age=15552000');
        handleRequest(req, res);
    });
}

/* WebSocket pass-through for the document editor.

   OnlyOffice opens a socket under /doc/<key>/c/... for live editing and saving.
   An upgrade request never reaches handleRequest, so it needs handling here or
   the editor loads and then silently fails to save — which would look like data
   loss rather than a configuration gap.

   Raw socket splicing, because this is a tunnel: once upgraded, neither side
   speaks HTTP any more. */
function proxyUpgrade(req, socket, head) {
    /* Logged on every path, success included.

       This handler previously only logged failures, so an empty console proved
       nothing: it could mean the upgrade never arrived, or that it arrived and
       worked. That ambiguity cost an evening of guessing. Now the console states
       plainly what happened to every socket. */
    console.log('[OFFICE WS] upgrade requested: ' + req.url.slice(0, 140));
    if (!ONLYOFFICE_ON) {
        console.log('[OFFICE WS] refused — OnlyOffice is not configured');
        return socket.destroy();
    }

    /* An upgrade request never reaches handleRequest, so the null-byte and
       traversal guard at the top of it does not apply here. Repeat it rather
       than assume the prefix check below is enough — this path forwards to
       another service, and a hostile path should not be relayed anywhere. */
    if (req.url.includes('\0') || req.url.includes('%00')) return socket.destroy();
    let decoded;
    try { decoded = decodeURIComponent(req.url.split('?')[0]); }
    catch (e) { return socket.destroy(); }
    if (decoded.includes('\0') || /(^|[\\/])\.\.([\\/]|$)/.test(decoded)) return socket.destroy();

    const url = req.url.split('?')[0];
    if (!isOfficePath(url)) {
        console.log('[OFFICE WS] refused — "' + url + '" is not a document-server path');
        return socket.destroy();
    }
    const target = new URL(ONLYOFFICE_URL);
    const lib = target.protocol === 'https:' ? https : http;
    const headers = Object.assign({}, req.headers);
    // Same reasoning as the HTTP proxy: keep the public Host so the document
    // server builds URLs the browser can actually reach.
    headers['x-forwarded-host'] = req.headers.host || '';
    headers['x-forwarded-proto'] = 'https';

    const upstream = lib.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        method: req.method,
        // Untouched, same as the HTTP proxy: nginx owns the version prefix.
        path: req.url,
        headers: headers,
        rejectUnauthorized: false
    });
    upstream.on('upgrade', (upRes, upSocket, upHead) => {
        console.log('[OFFICE WS] connected (' + upRes.statusCode + ') ' + url);
        // Replay the handshake to the browser, then join the two sockets.
        const lines = ['HTTP/1.1 101 Switching Protocols'];
        for (const [k, v] of Object.entries(upRes.headers)) lines.push(k + ': ' + v);
        socket.write(lines.join('\r\n') + '\r\n\r\n');
        if (upHead && upHead.length) socket.write(upHead);
        if (head && head.length) upSocket.write(head);
        upSocket.pipe(socket);
        socket.pipe(upSocket);
        const shut = () => { try { upSocket.destroy(); } catch (e) {} try { socket.destroy(); } catch (e) {} };
        upSocket.on('error', shut); socket.on('error', shut);
        upSocket.on('close', shut); socket.on('close', shut);
    });
    upstream.on('response', up => {
        // Upstream declined to upgrade; nothing useful to relay.
        console.log('[OFFICE WS] upstream refused to upgrade: HTTP ' + up.statusCode + ' for ' + url);
        socket.destroy();
    });
    upstream.on('error', e => {
        console.error('[OFFICE WS] ' + req.url + ' -> ' + e.message);
        socket.destroy();
    });
    upstream.end();
}
server.on('upgrade', proxyUpgrade);
if (httpsServer) httpsServer.on('upgrade', proxyUpgrade);

function handleRequest(req, res) {
    const url = req.url.split('?')[0];

    /* Reject hostile paths once, here, rather than in each static handler.

       Automated scanners probe every public IP for config files, and this server
       was seeing requests like:
           C:\app\External\<NUL>payment\<NUL>.env
       A null byte historically truncated a path in C-based filesystem calls, so
       "safe.html\0../../.env" could read something else entirely. Node rejects
       them, but only after the request has reached a file handler — and the error
       surfaced as noise in the console rather than a clean refusal.

       Traversal is blocked here too. resolveDocPath() already confines the
       document library, but the static handlers build paths by concatenation, so
       the guard belongs at the door. */
    if (req.url.includes('\0') || req.url.includes('%00')) {
        console.warn('[BLOCKED] null byte in path from ' + (req.socket.remoteAddress || '?'));
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('Bad request');
    }
    let decodedUrl = url;
    try {
        decodedUrl = decodeURIComponent(url);
    } catch (e) {
        // Malformed percent-encoding is never legitimate here.
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('Bad request');
    }
    if (decodedUrl.includes('\0') || /(^|[\\/])\.\.([\\/]|$)/.test(decodedUrl)) {
        console.warn('[BLOCKED] traversal in path: ' + decodedUrl.slice(0, 120));
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('Bad request');
    }

    if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT', 'Access-Control-Allow-Headers': 'Content-Type' });
        return res.end();
    }

    // GET health check (public)
    if (req.method === 'GET' && url === '/api/health') {
        return sendJSON(res, 200, { ok: true });
    }

    // POST upload proof of income (internal - protected)
    if (req.method === 'POST' && url.startsWith('/api/upload/income/')) {
        if (!checkAuth(req, res)) return;
        const studentId = decodeURIComponent(url.split('/')[4] || '');
        const uploadDir = path.join(__dirname, '..', 'uploads', 'income');
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

        let body = [];
        req.on('data', chunk => body.push(chunk));
        req.on('end', () => {
            const buf = Buffer.concat(body);
            const contentType = req.headers['content-type'] || '';
            const boundary = contentType.split('boundary=')[1];
            if (!boundary) return sendJSON(res, 400, { error: 'No boundary' });

            // Parse multipart
            const parts = buf.toString('binary').split('--' + boundary);
            for (const part of parts) {
                if (!part.includes('filename=')) continue;
                const nameMatch = part.match(/filename="([^"]+)"/);
                if (!nameMatch) continue;
                const origName = nameMatch[1];
                const ext = path.extname(origName);
                const safeName = `${studentId.replace(/[^a-zA-Z0-9]/g,'_')}_${Date.now()}${ext}`;
                const filePath = path.join(uploadDir, safeName);
                const headerEnd = part.indexOf('\r\n\r\n');
                if (headerEnd < 0) continue;
                const fileData = Buffer.from(part.slice(headerEnd + 4, part.lastIndexOf('\r\n')), 'binary');
                fs.writeFileSync(filePath, fileData);

                // Update DB
                const r = runSQL(`UPDATE rptMasterEnrollment SET ProofOfIncomeFile=${esc(safeName)},ProofOfIncomeUploaded=1 WHERE First_Name=${esc(studentId.split('|')[0])} AND Last_Name=${esc(studentId.split('|')[1])}`);
                if (!r.ok) return sendJSON(res, 500, { error: r.error });
                return sendJSON(res, 200, { success: true, file: safeName });
            }
            sendJSON(res, 400, { error: 'No file found in upload' });
        });
        return;
    }

    // GET download proof of income (internal - protected)
    if (req.method === 'GET' && url.startsWith('/api/download/income/')) {
        if (!checkAuth(req, res)) return;
        const fileName = decodeURIComponent(url.split('/')[4] || '');
        const filePath = path.join(__dirname, '..', 'uploads', 'income', fileName);
        if (!fs.existsSync(filePath)) { res.writeHead(404); return res.end('Not found'); }
        const ext = path.extname(fileName).toLowerCase();
        const mime = { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' }[ext] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime, 'Content-Disposition': `inline; filename="${fileName}"` });
        fs.createReadStream(filePath).pipe(res);
        return;
    }
    // GET students (internal - protected; classroom kiosk may read the roster)
    if (req.method === 'GET' && url === '/api/students') {
        if (!checkClassroomAuth(req, res)) return;
        // Ensure late-added columns exist (separate batch so metadata refreshes).
        runSQL(`IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='CCAPStartDate') ALTER TABLE rptMasterEnrollment ADD CCAPStartDate NVARCHAR(20);
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='HomeLanguage') ALTER TABLE rptMasterEnrollment ADD HomeLanguage NVARCHAR(60);
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='TransferredOut') ALTER TABLE rptMasterEnrollment ADD TransferredOut BIT NOT NULL DEFAULT 0;
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='TransferDate') ALTER TABLE rptMasterEnrollment ADD TransferDate NVARCHAR(20)`);
        const r = runSQL(`SELECT e.Id,e.Last_Name,e.First_Name,e.Birth_date,e.Start_Date,e.City_Town,e.Days_Old,e.RoomNumber,r.Room,r.Type,r.DCFSCapacity,e.Monday,e.Tuesday,e.Wednesday,e.Thursday,e.Friday,e.Active,e.Category,e.PFA_PI_na,e.F_R_P_Food,e.IEP,e.Military,ISNULL(e.HouseholdIncome,'') AS HouseholdIncome,ISNULL(e.ProofOfIncomeFile,'') AS ProofOfIncomeFile,ISNULL(CAST(e.ProofOfIncomeUploaded AS NVARCHAR),'0') AS ProofOfIncomeUploaded,ISNULL(e.PublicBenefits,'') AS PublicBenefits,ISNULL(CAST(e.HouseholdSize AS NVARCHAR),'') AS HouseholdSize,ISNULL(e.CCAPStartDate,'') AS CCAPStartDate,ISNULL(e.HomeLanguage,'') AS HomeLanguage,ISNULL(CAST(e.TransferredOut AS NVARCHAR),'0') AS TransferredOut,ISNULL(e.TransferDate,'') AS TransferDate FROM rptMasterEnrollment e LEFT JOIN dimClassrooms r ON e.RoomNumber=r.RoomNumber ORDER BY e.RoomNumber,e.Last_Name`);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        /* POSITIONAL: each key names the column at the same position in the SELECT
           above, so the two lists must be edited together or every field after the
           change is silently mis-keyed. The 11th column is DCFSCapacity but the API
           exposes it as Room_Capacity, so this list is authoritative over the aliases.
           No teacher name here: a child's teacher comes from the room, via
           /api/classrooms. */
        const rows = sqlRows(r.data, [
            'Id','Last_Name','First_Name','Birth_date','Start_Date','City_Town','Days_Old',
            'RoomNumber','Room','Type','Room_Capacity',
            'Monday','Tuesday','Wednesday','Thursday','Friday','Active','Category','PFA_PI_na',
            'F_R_P_Food','IEP','Military','HouseholdIncome','ProofOfIncomeFile',
            'ProofOfIncomeUploaded','PublicBenefits','HouseholdSize','CCAPStartDate','HomeLanguage',
            'TransferredOut','TransferDate']);
        /* Every roster, the CCAP page, the food program and the waiting list read this
           one endpoint, so an empty success here blanks the whole tool at once and looks
           like the data is gone. Refuse to be quiet about it. */
        const fault = readFault(r, rows, '/api/students');
        if (fault) return sendJSON(res, 500, {
            error: 'Could not read the student list, so this page is not showing an empty '
                 + 'centre - the database reported: ' + fault });
        return sendJSON(res, 200, rows);
    }

    // GET classrooms (internal - protected; classroom kiosk needs the room list)
    if (req.method === 'GET' && url === '/api/classrooms') {
        if (!checkClassroomAuth(req, res)) return;
        // Youngest-first age order (2 & 3 Year Olds before Pre-School), so the room roster
        // sidebar matches the attendance sidebars and the projection.
        const r = runSQL(`SELECT ${ROOM_COLS.join(',')} FROM dimClassrooms ORDER BY ${roomAgeOrderSql('RoomNumber')}`);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = sqlRows(r.data, ROOM_COLS);
        // No rooms means no page can place a child, so this one is never legitimately empty.
        const fault = readFault(r, rows, '/api/classrooms');
        if (fault) return sendJSON(res, 500, {
            error: 'Could not read the classroom list - the database reported: ' + fault });
        /* Teachers are attached from the Staff room links, the one source of truth, so
           no page or generated document can show a teacher who left. If that read
           fails, say so rather than sending rooms with blank teacher names: a dozen
           pages print this, including documents a parent signs. */
        const captions = roomTeacherCaptions();
        if (!captions.ok) return sendJSON(res, 500, {
            error: 'Could not read which staff are assigned to each room - the database '
                 + 'reported: ' + captions.error });
        return sendJSON(res, 200, applyRoomTeachers(rows, captions));
    }

    /* GET the F/R/P + CCAP guidelines and the in-force year (internal - protected).
       The server is the single source of truth for these numbers; the client fetches
       them here at page load instead of keeping its own copy, so updating the tables
       in ONE place (this file) flows to every page automatically. */
    if (req.method === 'GET' && url === '/api/frp-guidelines') {
        if (!checkAuth(req, res)) return;
        const t = usdaTables();
        return sendJSON(res, 200, {
            year: t.year,
            usdaFree: t.free,
            usdaReduced: t.reduced,
            ccap: ccapTable(),
        });
    }

    // POST new classroom (internal - protected)
    if (req.method === 'POST' && url === '/api/classrooms') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            // No teacher column: a new room gets its teachers by linking staff to it,
            // from the room editor's dropdowns or the person's own staff card.
            const sql = `INSERT INTO dimClassrooms (RoomNumber,Room,DCFSCapacity,AgeRange) VALUES (${parseInt(d.roomNumber)},${esc(d.room)},${parseInt(d.capacity)||10},${esc(d.ageRange)})`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // PUT update classroom (internal - protected)
    if (req.method === 'PUT' && url.startsWith('/api/classrooms/')) {
        if (!checkAuth(req, res)) return;
        const roomNumber = decodeURIComponent(url.split('/')[3] || '');
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const fields = [];
            if (d.room !== undefined)     fields.push(`Room=${esc(d.room)}`);
            // A `teacher` caption is deliberately NOT accepted. Teachers are the staff
            // links set below; there is no second copy to write.
            if (d.capacity !== undefined) fields.push(`DCFSCapacity=${parseInt(d.capacity) || 0}`);
            if (d.ageRange !== undefined) fields.push(`AgeRange=${esc(d.ageRange)}`);
            if (!fields.length) return sendJSON(res, 400, { error: 'Nothing to update' });
            const rn = parseInt(roomNumber);
            const whereClause = isNaN(rn) ? `RoomNumber=${esc(roomNumber)}` : `RoomNumber=${rn}`;
            let sql = `UPDATE dimClassrooms SET ${fields.join(',')} WHERE ${whereClause}`;
            // Staff ids unlinked from this room by this save, reported back so the editor
            // can say so rather than leaving a removal to be inferred from a re-read.
            let removedIds = [];
            /* Cascade a RENAME into the Staff name mirror. Staff link to a room by
               RoomNumber (the id), and Classroom is only a readable label; when the
               room's name changes here, refresh that label on every staff row linked
               to this room so the two can never disagree. Keyed on the numeric id, so
               it only runs for a real room number (not the legacy string-id path). */
            if (d.room !== undefined && !isNaN(rn)) {
                /* Both mirrors: a primary-linked person's Classroom and a secondary-
                   linked person's SecondaryClassroom both reflect this room's name. */
                sql += `;UPDATE Staff SET Classroom=${esc(d.room)} WHERE RoomNumber=${rn}`;
                sql += `;UPDATE Staff SET SecondaryClassroom=${esc(d.room)} WHERE SecondaryRoomNumber=${rn}`;
            }

            /* Two-way sync. The room editor sends the two teacher slots as staff IDs:
               teacher1Id = this room is that person's PRIMARY (RoomNumber), teacher2Id =
               this room is their SECONDARY (SecondaryRoomNumber) — matching the
               Teacher 1 / Teacher 2 columns. Point each person's link at this room,
               deriving the name mirror so it can't drift.

               CLEARING A SLOT NOW REMOVES THAT PERSON FROM THIS ROOM.

               It used to be add-only: an empty dropdown sent null, `parseInt(null,10)`
               gave NaN, the `!isNaN` guard skipped the UPDATE, and the request did
               nothing at all. The person's RoomNumber still pointed here, so they kept
               appearing as the room's teacher and kept appearing under this room on the
               staff scheduler — while this page optimistically blanked the cell, so the
               save looked like it had worked until the next read brought the name back.
               A removal that silently does nothing is worse than one that refuses.

               The original worry was real and is still respected: any number of staff may
               point at a room while the editor shows only two, so a blunt
               "clear everyone linked to this room" could unassign somebody these two
               dropdowns were never showing. So this is deliberately narrow — it clears
               ONLY the specific person who was displaced out of a slot, and only a link
               that points at THIS room:

                 - who was in each slot is re-derived server-side from the links
                   themselves (roomTeacherCaptions), never taken from the client;
                 - a person still named in either incoming slot is NOT displaced, so
                   swapping Teacher 1 and Teacher 2 clears nobody;
                 - both link columns are cleared for a displaced person, because the two
                   slots do NOT map cleanly onto primary/secondary. teacher1Id/teacher2Id
                   are just the first two of a merged list, so somebody shown in slot 2
                   may well be linked by RoomNumber, and one person can legitimately hold
                   both links to the same room. "Remove from this room" has to mean both,
                   or removal appears to work and the person stays.
                 - every statement is guarded `AND <link>=${rn}`, so it can never touch a
                   link to a DIFFERENT room.

               Only slots the caller actually sent are considered, so a partial save (a
               rename, a capacity change) cannot displace anybody. IDs are parsed to ints,
               so nothing a client sends reaches SQL unescaped. */
            if (!isNaN(rn)) {
                const t1 = parseInt(d.teacher1Id, 10);
                const t2 = parseInt(d.teacher2Id, 10);
                const slotSent = k => Object.prototype.hasOwnProperty.call(d, k);

                if (slotSent('teacher1Id') || slotSent('teacher2Id')) {
                    const cur = roomTeacherCaptions();
                    /* If the links cannot be read we do not know who is in the slots, so
                       we cannot clear safely. Refuse rather than fall back to the old
                       silent no-op — "couldn't read this" beats a save that reports
                       success and changes nothing (see sql-reads.md). */
                    if (!cur.ok) {
                        return sendJSON(res, 500, {
                            error: 'Could not read the current room assignments, so nothing was saved: '
                                + cur.error
                        });
                    }
                    const was = cur.byRoom[rn] || { teacher1Id: 0, teacher2Id: 0 };
                    const keep = [t1, t2].filter(n => !isNaN(n) && n > 0);
                    const displaced = [];
                    [['teacher1Id', was.teacher1Id], ['teacher2Id', was.teacher2Id]]
                        .forEach(([key, prevId]) => {
                            const prev = parseInt(prevId, 10) || 0;
                            if (!slotSent(key) || !prev) return;
                            if (keep.indexOf(prev) !== -1) return;      // moved slots, not removed
                            if (displaced.indexOf(prev) !== -1) return;
                            displaced.push(prev);
                        });
                    /* Clears come BEFORE the adds below, so a swap that clears and
                       re-points the same person ends with the add winning. */
                    displaced.forEach(id => {
                        sql += `;UPDATE Staff SET RoomNumber=NULL,Classroom=NULL,`
                            + `UpdatedAt=GETDATE() WHERE Id=${id} AND RoomNumber=${rn}`;
                        sql += `;UPDATE Staff SET SecondaryRoomNumber=NULL,SecondaryClassroom=NULL,`
                            + `UpdatedAt=GETDATE() WHERE Id=${id} AND SecondaryRoomNumber=${rn}`;
                    });
                    if (displaced.length) {
                        console.log('[PUT CLASSROOM] room ' + rn + ': removing staff '
                            + displaced.join(', ') + ' from this room');
                    }
                    removedIds = displaced;
                }

                if (!isNaN(t1) && t1 > 0) {
                    sql += `;UPDATE Staff SET RoomNumber=${rn},`
                        + `Classroom=(SELECT Room FROM dimClassrooms WHERE RoomNumber=${rn}),`
                        + `UpdatedAt=GETDATE() WHERE Id=${t1}`;
                }
                if (!isNaN(t2) && t2 > 0) {
                    sql += `;UPDATE Staff SET SecondaryRoomNumber=${rn},`
                        + `SecondaryClassroom=(SELECT Room FROM dimClassrooms WHERE RoomNumber=${rn}),`
                        + `UpdatedAt=GETDATE() WHERE Id=${t2}`;
                }
            }
            console.log('[PUT CLASSROOM]', sql);
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            /* A batch error still exits sqlcmd 0, so without this a refused UPDATE would
               be reported as a successful save — the same shape of lie this endpoint was
               already telling about removals. Now that the batch also unlinks staff, a
               half-applied write must not come back as success. */
            if (r.sqlError) {
                return sendJSON(res, 500, {
                    error: 'The database refused this change, so it may not have saved: ' + r.sqlError
                });
            }
            sendJSON(res, 200, { success: true, removed: removedIds });
        });
        return;
    }

    // POST new student (internal - protected)
    if (req.method === 'POST' && url === '/api/students') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            console.log('[POST] Saving:', d.firstName, d.lastName);
            /* Server-side guard against the blank/NULL junk row. The Enrolled Students
               form validates first name, last name and room before it posts, but that
               was the ONLY thing stopping a nameless/roomless row - a direct API call
               (or any future caller) bypassed it, and esc() turns a blank into SQL NULL,
               so the row saved, matched no room bucket, and vanished from the UI. Refuse
               here so a child can never be created without at least a name and a room. */
            const need = ['firstName', 'lastName', 'roomNumber'].filter(
                k => !String(d[k] == null ? '' : d[k]).trim());
            if (need.length) {
                return sendJSON(res, 400, { error: 'Missing required field(s): ' + need.join(', ')
                    + '. A student needs a first name, last name and room.' });
            }
            // Auto-calculate F/R/P from the one shared, date-based rule (see computeFrp).
            const frpFood = computeFrp({
                income: d.householdIncome,
                householdSize: d.householdSize,
                benefits: d.publicBenefits || '',
                isFoster: d.category === 'Foster',
                isMilitary: d.military === true || d.military === 'Yes',
                isPFA: d.pfaPiNa === 'PFA',
            });
            // Keep the link back to the pre-enrollment intake record so the rich
            // family/risk-factor data stays reachable after the child is enrolled.
            const preId = parseInt(d.preEnrollmentId);
            const preIdVal = isNaN(preId) ? 'NULL' : preId;
            const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='PreEnrollmentId') ALTER TABLE rptMasterEnrollment ADD PreEnrollmentId INT NULL;
                INSERT INTO rptMasterEnrollment (Last_Name,First_Name,Birth_date,Start_Date,City_Town,Days_Old,RoomNumber,Monday,Tuesday,Wednesday,Thursday,Friday,Active,Category,PFA_PI_na,F_R_P_Food,IEP,Military,HouseholdIncome,HouseholdSize,PublicBenefits,ProofOfIncomeUploaded,PreEnrollmentId) VALUES (${esc(d.lastName)},${esc(d.firstName)},${esc(d.birthDate)},${esc(d.startDate)},${esc(d.cityTown)},${esc(d.daysOld)},${esc(d.roomNumber)},${d.monday?1:0},${d.tuesday?1:0},${d.wednesday?1:0},${d.thursday?1:0},${d.friday?1:0},${esc(d.active)},${esc(d.category)},${esc(d.pfaPiNa)},${esc(frpFood)},${esc(d.iep)},${esc(d.military)},${esc(d.householdIncome)},${parseInt(d.householdSize)||0},${esc(d.publicBenefits)},0,${preIdVal});
                /* Return the new row's Id in the SAME batch as the INSERT. SCOPE_IDENTITY
                   is connection-scoped and runSQL opens a fresh sqlcmd connection each
                   call, so a separate query would read NULL — it must be selected here. */
                SELECT CAST(SCOPE_IDENTITY() AS INT) AS NewId;`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            // A batch error still exits sqlcmd 0 and discards the INSERT; catch it so a
            // failed save is never reported as success.
            if (r.sqlError) return sendJSON(res, 500, { error: r.sqlError });
            if (!r.data.includes('rows affected')) return sendJSON(res, 500, { error: 'No rows written: ' + r.data });

            /* The child is now officially enrolled off the waiting list, so give them
               their permanent document folder and drop in their first document — the
               pre-filled weighted eligibility form. Best-effort and non-fatal: a child
               is enrolled whether or not the library is reachable this instant, and the
               folder is created lazily anyway the next time anything files for them, so
               a failure here must not turn a successful enrollment into an error. The
               new row's Id is read back with SCOPE_IDENTITY so the seed targets the
               child just inserted. */
            try {
                // The trailing SELECT prints the new Id as a bare number line in the
                // sqlcmd output; pick the first standalone integer after the insert.
                const idLine = String(r.data || '').split('\n')
                    .map(l => l.trim()).find(l => /^\d+$/.test(l));
                const newId = idLine ? parseInt(idLine) : 0;
                if (newId) {
                    // Start the child's enrollment history from their start date.
                    history.created(newId, d.startDate, actorLabel(req));
                    /* Enrolled from the waiting list: the family's application becomes the
                       child's family record (parents, address, risk answers). A sibling
                       already here with the same parent email or phone is the same family,
                       so the child joins that household. Before the folder seed, so the
                       seeded forms read the family record. */
                    if (!isNaN(preId)) {
                        const ad = family.adoptApplication(newId, preId, actorLabel(req));
                        if (!ad.ok) console.warn('[ENROLL] family record not created from application ' + preId + ': ' + ad.error);
                    }
                    const seeded = seedWeightedEligibilityDoc(newId);
                    if (!seeded.ok) console.warn('[ENROLL] child folder/seed deferred: ' + (seeded.error || 'unknown'));
                } else {
                    console.warn('[ENROLL] could not read new student id; folder will be created on first filing');
                }
            } catch (e) {
                console.warn('[ENROLL] seed step skipped: ' + e.message);
            }

            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // GET screening summary for every student (internal - protected).
    // One row per student/type/period so the roster can show dates, concerns and
    // referral status without a request per child.
    if (req.method === 'GET' && url === '/api/screening-summary') {
        if (!checkClassroomAuth(req, res)) return;
        const summaryYear = resolveSchoolYear(new URLSearchParams(req.url.split('?')[1] || '').get('year'));
        const summaryEnsure = schoolYearColumnSQL('ScreeningScores');
        // Concern logic differs by instrument:
        //  ASQ-3      higher score is better, so 'Below' cutoff is the concern.
        //  ASQ:SE-2   higher score means more concern, so 'Above' cutoff is the concern.
        const sql = summaryEnsure + `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ScreeningScores') SELECT 0 AS StudentId WHERE 1=0
            ELSE
            SELECT StudentId,
                ISNULL(ScreeningType,'') AS ScreeningType,
                ISNULL(Period,'') AS Period,
                ISNULL(ScreeningDate,'') AS ScreeningDate,
                ISNULL(ReferralMade,'') AS ReferralMade,
                CASE WHEN ScreeningType='ASQ-3' AND (CommStatus='Below' OR GrossStatus='Below' OR FineStatus='Below' OR ProblemStatus='Below' OR PersonalStatus='Below') THEN 'concern'
                     WHEN ScreeningType='ASQ-3' AND (CommStatus='Monitor' OR GrossStatus='Monitor' OR FineStatus='Monitor' OR ProblemStatus='Monitor' OR PersonalStatus='Monitor') THEN 'monitor'
                     WHEN ScreeningType<>'ASQ-3' AND SEResult='Above' THEN 'concern'
                     WHEN ScreeningType<>'ASQ-3' AND SEResult='Monitor' THEN 'monitor'
                     ELSE 'ok' END AS Flag
            FROM ScreeningScores WHERE SchoolYear=${esc(summaryYear)}`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = r.data.trim().split('\n')
            .filter(l => /^\s*\d+\s*\|/.test(l))
            .map(l => {
                const v = l.split('|').map(x => x.trim());
                return { StudentId: v[0], ScreeningType: v[1], Period: v[2], ScreeningDate: v[3], ReferralMade: v[4], Flag: v[5] };
            });
        return sendJSON(res, 200, rows);
    }

    // GET the pre-enrollment intake record linked to a student (internal - protected).
    // Prefers the stored PreEnrollmentId; falls back to an exact child name + DOB match
    // for students enrolled before the link existed.
    if (req.method === 'GET' && url.startsWith('/api/student-intake/')) {
        if (!checkAuth(req, res)) return;
        const studentId = parseInt(url.split('/')[3]);
        if (!studentId) return sendJSON(res, 400, { error: 'Student ID required' });
        // HomeLanguage was added after the original waiting-list table; make it
        // available to the prefill query without assuming every database started new.
        runSQL(`IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='HomeLanguage') ALTER TABLE PreEnrollment ADD HomeLanguage NVARCHAR(60);
${preEnrollInterviewEnsureSQL()}`);
        // Free-text columns are flattened: rows are returned as pipe-delimited lines
        // split on newlines, so an embedded newline would corrupt the record.
        const flat = col => `REPLACE(REPLACE(ISNULL(${col},''),CHAR(13),' '),CHAR(10),' ')`;
        const cols = `p.Id,ISNULL(p.SubmittedAt,'') AS SubmittedAt,ISNULL(p.FirstName,'') AS ParentFirst,ISNULL(p.LastName,'') AS ParentLast,`
            + `ISNULL(p.Phone,'') AS Phone,ISNULL(p.Email,'') AS Email,ISNULL(p.Address,'') AS Address,ISNULL(p.City,'') AS City,ISNULL(p.Zip,'') AS Zip,`
            + `ISNULL(p.ChildName,'') AS ChildName,ISNULL(p.ChildBirthDate,'') AS ChildBirthDate,ISNULL(p.AgeGroup,'') AS AgeGroup,ISNULL(p.DaysRequested,'') AS DaysRequested,`
            + `ISNULL(CAST(p.Score AS NVARCHAR),'') AS Score,ISNULL(p.WaitlistStatus,'') AS WaitlistStatus,`
            + `ISNULL(p.Homeless,'') AS Homeless,ISNULL(p.FosterAdopted,'') AS FosterAdopted,ISNULL(p.IEP,'') AS IEP,ISNULL(p.EarlyIntervention,'') AS EarlyIntervention,`
            + `ISNULL(p.AbuseHistory,'') AS AbuseHistory,ISNULL(p.MentalIllness,'') AS MentalIllness,ISNULL(p.DcfsInvolvement,'') AS DcfsInvolvement,`
            + `ISNULL(p.SubstanceAbuse,'') AS SubstanceAbuse,ISNULL(p.CaregiverOther,'') AS CaregiverOther,ISNULL(p.FamilyDeath,'') AS FamilyDeath,`
            + `ISNULL(p.LowBirthWeight,'') AS LowBirthWeight,ISNULL(p.ParentIncarcerated,'') AS ParentIncarcerated,ISNULL(p.TeenParent,'') AS TeenParent,`
            + `ISNULL(p.NoHSDiploma,'') AS NoHSDiploma,ISNULL(p.BornOutsideUS,'') AS BornOutsideUS,ISNULL(p.NonEnglishHome,'') AS NonEnglishHome,`
            + `ISNULL(p.ActiveMilitary,'') AS ActiveMilitary,ISNULL(p.PriorEarlyLearning,'') AS PriorEarlyLearning,ISNULL(p.BrightpointSubsidy,'') AS BrightpointSubsidy,`
            + `${flat('p.LivingSituation')} AS LivingSituation,ISNULL(p.HouseholdIncome,'') AS HouseholdIncome,ISNULL(CAST(p.HouseholdSize AS NVARCHAR),'') AS HouseholdSize,`
            + `ISNULL(p.PublicBenefits,'') AS PublicBenefits,ISNULL(p.HomeLanguage,'') AS HomeLanguage,`
            // PICC PI5.C / PI5.G / PI5.F priority populations. Added to the intake
            // form later than the rest, so older records return blank here.
            + `ISNULL(p.ScreeningDelayNoEi,'') AS ScreeningDelayNoEi,ISNULL(p.ParentEll,'') AS ParentEll,ISNULL(p.IncomeBelow50Fpl,'') AS IncomeBelow50Fpl,`
            + `${flat('p.Notes')} AS Notes,`
            // Parent Interview answers from the application (not scored), plus siblings.
            + preEnrollInterviewCols();
        /* Match the intake three ways, best first, taking the FIRST that hits — the
           SAME proven rule childRecordsForSeed uses. The earlier version here used
           CONVERT (throws on a bad date) and a case-sensitive name compare with no
           name-only tier, which made most backfilled children match nothing and the
           admin roster form prefill blank. Case/whitespace-folded name + TRY_CONVERT
           date, plus a name-only newest-submission fallback for a DOB typo/format
           mismatch, fixes that without loosening the authoritative PreEnrollmentId
           link. TOP 1 over the priority-ordered union keeps the best available match. */
        const nameMatch = `LOWER(LTRIM(RTRIM(p.ChildName)))=LOWER(LTRIM(RTRIM(e.First_Name+' '+e.Last_Name)))`;
        // The inner SELECTs alias every column; the outer SELECT must reference those
        // aliases (NOT the p.-prefixed expressions, which don't exist at that level).
        const keys = ['Id','SubmittedAt','ParentFirst','ParentLast','Phone','Email','Address','City','Zip','ChildName','ChildBirthDate','AgeGroup','DaysRequested','Score','WaitlistStatus','Homeless','FosterAdopted','IEP','EarlyIntervention','AbuseHistory','MentalIllness','DcfsInvolvement','SubstanceAbuse','CaregiverOther','FamilyDeath','LowBirthWeight','ParentIncarcerated','TeenParent','NoHSDiploma','BornOutsideUS','NonEnglishHome','ActiveMilitary','PriorEarlyLearning','BrightpointSubsidy','LivingSituation','HouseholdIncome','HouseholdSize','PublicBenefits','HomeLanguage','ScreeningDelayNoEi','ParentEll','IncomeBelow50Fpl','Notes'].concat(PE_INTERVIEW_KEYS, ['MatchType']);
        const outerCols = keys.join(',');
        const sql = `SELECT TOP 1 ${outerCols} FROM (
            SELECT TOP 1 1 AS pri, ${cols},'linked' AS MatchType FROM rptMasterEnrollment e INNER JOIN PreEnrollment p ON p.Id = e.PreEnrollmentId WHERE e.Id=${studentId} ORDER BY p.Id DESC
            UNION ALL
            SELECT TOP 1 2 AS pri, ${cols},'name+dob' AS MatchType FROM rptMasterEnrollment e INNER JOIN PreEnrollment p ON ${nameMatch} AND TRY_CONVERT(date,p.ChildBirthDate)=TRY_CONVERT(date,e.Birth_date) WHERE e.Id=${studentId} ORDER BY p.Id DESC
            UNION ALL
            SELECT TOP 1 3 AS pri, ${cols},'name' AS MatchType FROM rptMasterEnrollment e INNER JOIN PreEnrollment p ON ${nameMatch} WHERE e.Id=${studentId} ORDER BY p.Id DESC
        ) matches ORDER BY pri`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const line = r.data.trim().split('\n').find(l => /^\s*\d+\s*\|/.test(l));
        let rec = { found: false };
        if (line) {
            const v = line.split('|').map(x => x.trim());
            rec = { found: true };
            keys.forEach((k, i) => rec[k] = v[i] || '');
        }
        /* The family record (parents, address, risk answers staff have confirmed) is laid
           over the application: it is the maintained copy, and for a child with no
           application it is the only one. Same keys, so the Parent Interview prefill and
           every other reader need no change. A failed read falls back to the application
           alone, loudly, rather than failing the interview. */
        try {
            const fam = family.intakeFor(studentId);
            if (Object.keys(fam).length) {
                if (!rec.found) { rec = { found: true, MatchType: 'family record' }; keys.forEach(k => { if (rec[k] == null) rec[k] = ''; }); }
                Object.assign(rec, fam);
                rec.FamilyRecord = true;
            }
        } catch (e) { console.error('[INTAKE] family record not read for ' + studentId + ': ' + e.message); }
        return sendJSON(res, 200, rec);
    }

    /* GET just the parent's name for a student — /api/student-parent-name/:id.

       A teacher filling out the Permission Slip needs a name to autofill, but
       /api/student-intake/:id (above) is checkAuth-only because it also returns
       abuse history, mental illness, DCFS involvement, substance abuse, and other
       intake fields no teacher should see. Rather than loosen that guard, this is a
       narrow sibling: same PreEnrollment linking rule (stored PreEnrollmentId first,
       falling back to an exact child name + DOB match), but selects only the
       parent's name. Guarded by checkClassroomAuth so any signed-in teacher, or the
       classroom kiosk, can use it. */
    if (req.method === 'GET' && url.startsWith('/api/student-parent-name/')) {
        if (!checkClassroomAuth(req, res)) return;
        const studentId = parseInt(url.split('/')[3]);
        if (!studentId) return sendJSON(res, 400, { error: 'Student ID required' });
        // The family record first: it is the parent's name staff maintain.
        try {
            const fn = family.guardianNames([studentId])[String(studentId)];
            if (fn) return sendJSON(res, 200, { found: true, parentName: fn });
        } catch (e) { console.error('[PARENT NAME] family record not read for ' + studentId + ': ' + e.message); }
        const sql = `SELECT TOP 1 ISNULL(p.FirstName,'') AS ParentFirst,ISNULL(p.LastName,'') AS ParentLast
            FROM rptMasterEnrollment e INNER JOIN PreEnrollment p ON p.Id = e.PreEnrollmentId WHERE e.Id=${studentId}
            UNION ALL
            SELECT TOP 1 ISNULL(p.FirstName,'') AS ParentFirst,ISNULL(p.LastName,'') AS ParentLast
            FROM rptMasterEnrollment e INNER JOIN PreEnrollment p
                ON LTRIM(RTRIM(p.ChildName))=LTRIM(RTRIM(e.First_Name+' '+e.Last_Name)) AND CONVERT(date,p.ChildBirthDate)=CONVERT(date,e.Birth_date)
                WHERE e.Id=${studentId} AND e.PreEnrollmentId IS NULL`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        // No leading numeric Id on this query (sqlcmd runs with -h -1, so there is no
        // header row to skip either) — just take the first real data line.
        const line = r.data.trim().split('\n')
            .find(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()));
        if (!line) return sendJSON(res, 200, { found: false, parentName: '' });
        const v = line.split('|').map(x => x.trim());
        const parentName = [v[0], v[1]].filter(Boolean).join(' ');
        return sendJSON(res, 200, { found: !!parentName, parentName: parentName });
    }

    // PUT update student (internal - protected)
    if (req.method === 'PUT' && url.startsWith('/api/students/')) {
        if (!checkAuth(req, res)) return;
        const parts = url.split('/');
        const origFirst = decodeURIComponent(parts[3] || '');
        const origLast  = decodeURIComponent(parts[4] || '');
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });

            // Recompute F_R_P_Food only when both income and size are supplied, using the
            // one shared, date-based rule (see computeFrp) so a save and a bulk recalc agree.
            const hasIncome = d.householdIncome !== undefined && d.householdIncome !== '';
            const hasSize   = d.householdSize !== undefined && d.householdSize !== '';
            if (hasIncome && hasSize) {
                d.frpFood = computeFrp({
                    income: d.householdIncome,
                    householdSize: d.householdSize,
                    benefits: d.publicBenefits || '',
                    isFoster: d.category === 'Foster',
                    isMilitary: d.military === true || d.military === 'Yes',
                    isPFA: d.pfaPiNa === 'PFA',
                });
            }

            const fields = [];
            if (d.lastName !== undefined)        fields.push(`Last_Name=${esc(d.lastName)}`);
            if (d.firstName !== undefined)       fields.push(`First_Name=${esc(d.firstName)}`);
            if (d.birthDate !== undefined)       fields.push(`Birth_date=${esc(d.birthDate)}`);
            if (d.startDate !== undefined)       fields.push(`Start_Date=${esc(d.startDate)}`);
            if (d.cityTown !== undefined)        fields.push(`City_Town=${esc(d.cityTown)}`);
            if (d.daysOld !== undefined)         fields.push(`Days_Old=${esc(d.daysOld)}`);
            if (d.roomNumber !== undefined)      fields.push(`RoomNumber=${esc(d.roomNumber)}`);
            if (d.monday !== undefined)          fields.push(`Monday=${d.monday?1:0}`);
            if (d.tuesday !== undefined)         fields.push(`Tuesday=${d.tuesday?1:0}`);
            if (d.wednesday !== undefined)       fields.push(`Wednesday=${d.wednesday?1:0}`);
            if (d.thursday !== undefined)        fields.push(`Thursday=${d.thursday?1:0}`);
            if (d.friday !== undefined)          fields.push(`Friday=${d.friday?1:0}`);
            if (d.active !== undefined)          fields.push(`Active=${esc(d.active)}`);
            if (d.category !== undefined)        fields.push(`Category=${esc(d.category)}`);
            if (d.pfaPiNa !== undefined)         fields.push(`PFA_PI_na=${esc(d.pfaPiNa)}`);
            if (d.frpFood !== undefined)         fields.push(`F_R_P_Food=${esc(d.frpFood)}`);
            if (d.iep !== undefined)             fields.push(`IEP=${esc(d.iep)}`);
            if (d.military !== undefined)        fields.push(`Military=${esc(d.military)}`);
            if (d.householdIncome !== undefined)  fields.push(`HouseholdIncome=${esc(d.householdIncome)}`);
            if (d.householdSize !== undefined)    fields.push(`HouseholdSize=${d.householdSize?parseInt(d.householdSize):'NULL'}`);
            if (d.publicBenefits !== undefined)   fields.push(`PublicBenefits=${esc(d.publicBenefits)}`);
            if (d.proofOfIncome !== undefined)    fields.push(`ProofOfIncomeUploaded=${d.proofOfIncome?1:0}`);
            if (d.ccapStartDate !== undefined)    fields.push(`CCAPStartDate=${esc(d.ccapStartDate)}`);
            if (d.homeLanguage !== undefined)     fields.push(`HomeLanguage=${esc(d.homeLanguage)}`);
            if (!fields.length) return sendJSON(res, 400, { error: 'Nothing to update' });
            // Never let an update blank a name to NULL - that is how a real child turns
            // into an unnamed junk row. If firstName/lastName are being set, they must
            // be non-empty (leaving them out of the body entirely is still fine).
            if (d.firstName !== undefined && !String(d.firstName).trim())
                return sendJSON(res, 400, { error: 'First name cannot be blanked.' });
            if (d.lastName !== undefined && !String(d.lastName).trim())
                return sendJSON(res, 400, { error: 'Last name cannot be blanked.' });
            /* Prefer the stable numeric Id when the caller sends one, and fall back to
               the name in the URL only when it does not. Keying on First_Name+Last_Name
               was the last name-keyed write left: two children sharing a name were BOTH
               updated by one save, and a rename matched on the pre-rename name. The Id
               targets exactly one row and survives a rename. The name path stays for
               backward compatibility with any caller that has not been updated yet. */
            const idNum = parseInt(d.id, 10);
            const whereClause = idNum
                ? `Id=${idNum}`
                : `First_Name=${esc(origFirst)} AND Last_Name=${esc(origLast)}`;
            const lastDay = readLastDay(d.lastDayAttended);
            if (!lastDay.ok) return sendJSON(res, 400, { error: lastDay.error });
            // Snapshot for the enrollment history (same row(s), aliased e).
            const hTok = history.before(idNum
                ? `e.Id=${idNum}`
                : `e.First_Name=${esc(origFirst)} AND e.Last_Name=${esc(origLast)}`);
            const sql = `UPDATE rptMasterEnrollment SET ${fields.join(',')} WHERE ${whereClause}`;
            console.log('[PUT SQL]', sql);
            const r = runSQL(sql);
            console.log('[PUT RESULT]', JSON.stringify(r));
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            // A batch error (e.g. a value too long for its column) leaves sqlcmd exit 0
            // but discards the write - runSQL surfaces it as sqlError. Treat as failure
            // so a truncated/failed save can't report success.
            if (r.sqlError) return sendJSON(res, 500, { error: r.sqlError });
            if (!r.data.includes('rows affected')) return sendJSON(res, 500, { error: 'No rows updated: ' + r.data });
            history.after(hTok, { by: actorLabel(req), lastDayAttended: lastDay.value });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    /* PUT /api/classroom-roster/:id — a teacher updating their own room's roster.

       The broad PUT /api/students above is checkAuth (centre-admin only) because it can
       change a child's name, income, benefits and eligibility. A classroom teacher needs
       a much narrower reach: from the My Classroom tab they only move a child's ROOM,
       ATTENDING DAYS, PROGRAM and ACTIVE flag. So this is a separate, checkClassroomAuth
       endpoint (any signed-in staff token, like the child forms) that touches ONLY those
       columns, keyed by the numeric Id. It cannot rename a child or alter their financials
       — those stay with the centre-admin PUT. */
    if (req.method === 'PUT' && url.match(/^\/api\/classroom-roster\/\d+$/)) {
        if (!checkClassroomAuth(req, res)) return;
        const sid = parseInt(url.split('/')[3], 10);
        if (!sid) return sendJSON(res, 400, { error: 'Bad student id' });
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const fields = [];
            if (d.roomNumber !== undefined) fields.push(`RoomNumber=${esc(d.roomNumber)}`);
            if (d.monday !== undefined)     fields.push(`Monday=${d.monday ? 1 : 0}`);
            if (d.tuesday !== undefined)    fields.push(`Tuesday=${d.tuesday ? 1 : 0}`);
            if (d.wednesday !== undefined)  fields.push(`Wednesday=${d.wednesday ? 1 : 0}`);
            if (d.thursday !== undefined)   fields.push(`Thursday=${d.thursday ? 1 : 0}`);
            if (d.friday !== undefined)     fields.push(`Friday=${d.friday ? 1 : 0}`);
            if (d.pfaPiNa !== undefined)    fields.push(`PFA_PI_na=${esc(d.pfaPiNa)}`);
            if (d.active !== undefined)     fields.push(`Active=${esc(d.active)}`);
            if (!fields.length) return sendJSON(res, 400, { error: 'Nothing to update' });
            const lastDay = readLastDay(d.lastDayAttended);
            if (!lastDay.ok) return sendJSON(res, 400, { error: lastDay.error });
            const hTok = history.before(`e.Id=${sid}`);
            const sql = `UPDATE rptMasterEnrollment SET ${fields.join(',')} WHERE Id=${sid}`;
            console.log('[ROSTER PUT SQL]', sql);
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (r.sqlError) return sendJSON(res, 500, { error: r.sqlError });
            if (!r.data.includes('rows affected')) return sendJSON(res, 404, { error: 'No student with that id.' });
            history.after(hTok, { by: actorLabel(req), lastDayAttended: lastDay.value });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    /* DELETE a student outright — /api/students/:id.

       There is no soft "withdraw" here; that is what Active='No' (or the transfer
       flag) is for. This is for a genuine mistake: a duplicate row, or a test entry
       that should never have existed (e.g. the Keeley Holliday double-save). So it is
       guarded by checkAuth (centre admin only), keyed by the numeric Id ONLY (never by
       name - two children can share a name, which is exactly how the duplicate arose),
       and it is deliberately cautious about linked data.

       None of the child tables (ISBETracking, PermissionSlips, ChildSignatures,
       ChildDocChecklist, ScreeningScores, ParentInterviews, ParentCodes, and the PICC
       form tables) declare a foreign key, so deleting the enrollment row would silently
       ORPHAN any of their rows rather than error. So: count those first. If anything is
       linked and the caller did not pass ?force=1, REFUSE and return the counts, so the
       UI can warn "this child has real records". With force=1, delete the child rows in
       the same batch as the enrollment row, so nothing is left dangling. */
    if (req.method === 'DELETE' && url.match(/^\/api\/students\/\d+$/)) {
        if (!checkAuth(req, res)) return;
        const sid = parseInt(url.split('/')[3]);
        if (isNaN(sid)) return sendJSON(res, 400, { error: 'Bad student id' });
        const force = new URLSearchParams(req.url.split('?')[1] || '').get('force') === '1';

        // Confirm the row exists and get the name back for the response/log.
        const who = runSQLRows(
            `SELECT ISNULL(First_Name,'') AS First_Name, ISNULL(Last_Name,'') AS Last_Name
             FROM rptMasterEnrollment WHERE Id=${sid}`);
        if (!who.ok) return sendJSON(res, 500, { error: who.error });
        if (!who.rows.length) return sendJSON(res, 404, { error: 'No student with that id.' });
        const name = (who.rows[0].First_Name + ' ' + who.rows[0].Last_Name).trim();

        // Child tables keyed by StudentId. Kept in one list so the count and the
        // force-delete cleanup can never drift apart. PICC form tables come from the
        // shared PI_DOC_FORMS config so a new form type is covered automatically.
        // (Households and Guardians are the family's, shared with siblings, so they stay.)
        const childTables = ['ISBETracking', 'PermissionSlips', 'ChildSignatures',
            'ChildFiles', 'ChildDocChecklist', 'ScreeningScores', 'ParentInterviews',
            'ParentCodes', 'PIWeightedEligibility', 'ChildRiskFactors', 'PiEnrollmentNotes'];
        try {
            Object.values(PI_DOC_FORMS).forEach(cfg => {
                if (cfg && cfg.table && childTables.indexOf(cfg.table) === -1) childTables.push(cfg.table);
            });
        } catch (e) { /* PI_DOC_FORMS optional; core tables still covered */ }

        // Count linked rows per table, ignoring tables that do not exist yet.
        const counts = {};
        let linkedTotal = 0;
        childTables.forEach(t => {
            const c = runSQLRows(
                `IF OBJECT_ID('${t}','U') IS NOT NULL
                     SELECT COUNT(*) AS n FROM ${t} WHERE StudentId=${sid}
                 ELSE SELECT 0 AS n`);
            const n = (c.ok && c.rows.length) ? (parseInt(c.rows[0].n) || 0) : 0;
            if (n > 0) { counts[t] = n; linkedTotal += n; }
        });

        if (linkedTotal > 0 && !force) {
            // Refuse: make the caller confirm, and tell them exactly what is attached.
            return sendJSON(res, 409, {
                error: 'linked-records',
                name: name,
                linked: counts,
                linkedTotal: linkedTotal,
                message: name + ' has ' + linkedTotal + ' saved record(s) attached '
                    + '(' + Object.keys(counts).join(', ') + '). Re-send with force to delete '
                    + 'the child and those records.'
            });
        }

        // Delete child rows first (only from tables that exist), then the enrollment
        // row, in one batch. @@ROWCOUNT on the final delete confirms the child went.
        let sql = '';
        childTables.forEach(t => {
            sql += `IF OBJECT_ID('${t}','U') IS NOT NULL DELETE FROM ${t} WHERE StudentId=${sid};\n`;
        });
        sql += `DELETE FROM rptMasterEnrollment WHERE Id=${sid};\nSELECT @@ROWCOUNT AS Deleted;`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        console.log('[DELETE STUDENT]', sid, name, 'force=' + force, 'linked=' + linkedTotal);
        return sendJSON(res, 200, { success: true, name: name, deletedLinked: linkedTotal });
    }

    /* POST mark a child transferred out (or undo it) — /api/students/:id/transfer.

       A transfer is NOT the same as a plain withdrawal. A withdrawn child flips
       Active to 'No' and drops off every roster and count, which is right for a child
       who simply left. But a PFA/PI child who transfers out mid-year still needs to be
       visible on the ISBE roster for the rest of that school year, so staff can finish
       the transition plan / referral paperwork the transfer itself requires. There was
       no field for this before — only Active — so this adds two:
         TransferredOut (bit)   — the child transferred rather than withdrew
         TransferDate  (date)   — when, so the roster shows them only for that year

       Marking transferred also sets Active='No' so the child leaves the ACTIVE counts
       (attendance, capacity, FRP) everywhere else; the ISBE roster then re-includes
       them explicitly via TransferredOut. Undoing restores Active='Yes' and clears the
       transfer. Guarded by checkAuth (a centre-admin action, like the other student
       mutations). */
    if (req.method === 'POST' && url.match(/^\/api\/students\/\d+\/transfer$/)) {
        if (!checkAuth(req, res)) return;
        const sid = parseInt(url.split('/')[3]);
        if (isNaN(sid)) return sendJSON(res, 400, { error: 'Bad student id' });
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            // Ensure the columns exist even if /api/students has not been hit yet.
            runSQL(`IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='TransferredOut') ALTER TABLE rptMasterEnrollment ADD TransferredOut BIT NOT NULL DEFAULT 0;
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='TransferDate') ALTER TABLE rptMasterEnrollment ADD TransferDate NVARCHAR(20)`);

            const transferred = d.transferred === true || d.transferred === 'true' || d.transferred === 1;
            const hTok = history.before(`e.Id=${sid}`);
            let sql;
            if (transferred) {
                // Accept a supplied date, else stamp today. Kept as YYYY-MM-DD text to
                // match the other date columns on this table.
                const dateVal = /^\d{4}-\d{2}-\d{2}$/.test(String(d.date || ''))
                    ? d.date : new Date().toISOString().split('T')[0];
                sql = `UPDATE rptMasterEnrollment SET TransferredOut=1,TransferDate=${esc(dateVal)},Active='No' WHERE Id=${sid}`;
            } else {
                sql = `UPDATE rptMasterEnrollment SET TransferredOut=0,TransferDate=NULL,Active='Yes' WHERE Id=${sid}`;
            }
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (!r.data.includes('rows affected')) return sendJSON(res, 404, { error: 'No matching child.' });
            // The transfer date is the last day attended, so they leave the roster the day after.
            const xferDay = transferred && /^\d{4}-\d{2}-\d{2}$/.test(String(d.date || '')) ? String(d.date) : null;
            history.after(hTok, { by: actorLabel(req), lastDayAttended: readLastDay(xferDay).value });
            return sendJSON(res, 200, { success: true, transferred: transferred });
        });
    }

    /* GET /api/roster-as-of?date=YYYY-MM-DD — the children enrolled on that day, with the
       room, days and program they had THEN. Same tier as /api/students (it is the same
       data, as of another day). A failed read is a 500, never an empty roster (see the
       sql-reads steering: an empty answer here would read as "nobody was enrolled"). */
    if (req.method === 'GET' && url.startsWith('/api/roster-as-of')) {
        if (!checkClassroomAuth(req, res)) return;
        const date = new URLSearchParams(req.url.split('?')[1] || '').get('date') || '';
        if (!EH.isIsoDate(date)) return sendJSON(res, 400, { error: 'Give the date as YYYY-MM-DD.' });
        const r = history.rosterAsOf(date);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        return sendJSON(res, 200, { ok: true, date, children: r.rows });
    }

    /* GET /api/history/missing-end-dates — inactive children with no recorded leaving date
       (they left before the history began). Centre admin. */
    if (req.method === 'GET' && url === '/api/history/missing-end-dates') {
        if (!checkAuth(req, res)) return;
        const r = history.missingEndDates();
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        return sendJSON(res, 200, { ok: true, children: r.rows });
    }

    /* ── Food Program Monthly Reporting (foodreport.html → Monthly Reporting tab) ──
       Replaces the two FY workbooks ("Food Program Purchases and Reporting" and
       "Personnel Activity Calculations"). Each SHEET is a "book", stored as one JSON
       document per fiscal year, in the sheet's own layout:
         revenue    Monthly Food Check, every year side by side (fiscal year 'all')
         foodcosts  Food Costs purchase log (Sara and Jeremy)
         overhead   Overhead Costs (Monroe, WM, Mortgage, other)
         personnel  Personnel Activity Calculations
       The fiscal year is its START year ("2025" = FY 2025-26), as in the workbook headers.

       Tier: Food Costs is any signed-in staff member (Sara and Jeremy enter purchases);
       the money sheets (revenue, overhead, personnel) are centre admin only.

       Saves carry the Version they were loaded at. If someone else saved in between the
       save is refused (409) instead of silently overwriting their entries. A failed read
       is a 500, never an empty sheet (sql-reads steering). */
    if (url.startsWith('/api/monthly-reporting') && (req.method === 'GET' || req.method === 'PUT')) {
        // afr = the CACFP Annual Financial Report worksheet (one per fiscal year), copied into WINS.
        const MR_BOOKS = { revenue: 'admin', foodcosts: 'staff', overhead: 'admin', personnel: 'admin', afr: 'admin' };
        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        const book = qs.get('book') || '';
        const fy = qs.get('fy') || '';
        if (!Object.prototype.hasOwnProperty.call(MR_BOOKS, book)) return sendJSON(res, 400, { error: 'Unknown sheet' });
        if (book === 'revenue' ? fy !== 'all' : !/^\d{4}$/.test(fy)) return sendJSON(res, 400, { error: 'Bad fiscal year' });
        if (MR_BOOKS[book] === 'admin' ? !checkAuth(req, res) : !checkClassroomAuth(req, res)) return;
        const MR_ENSURE = `IF OBJECT_ID(N'dbo.MonthlyReporting', N'U') IS NULL
CREATE TABLE dbo.MonthlyReporting (
    Id         INT IDENTITY(1,1) PRIMARY KEY,
    Book       NVARCHAR(20)  NOT NULL,
    FiscalYear NVARCHAR(10)  NOT NULL,
    DataJson   NVARCHAR(MAX) NOT NULL,
    Version    INT           NOT NULL DEFAULT 1,
    UpdatedAt  DATETIME2     NOT NULL DEFAULT SYSDATETIME(),
    UpdatedBy  NVARCHAR(100) NULL,
    CONSTRAINT UQ_MonthlyReporting UNIQUE (Book, FiscalYear)
);
GO
`;
        // book and fy are whitelisted / pattern-checked above, so they are safe to inline.
        const where = `Book = N'${book}' AND FiscalYear = N'${fy}'`;
        if (req.method === 'GET') {
            const r = runSQLRows(`SELECT DataJson, Version, CONVERT(NVARCHAR(16), UpdatedAt, 120) AS UpdatedAt,
       ISNULL(UpdatedBy, N'') AS UpdatedBy FROM dbo.MonthlyReporting WHERE ${where}`, MR_ENSURE);
            if (!r.ok) return sendJSON(res, 500, { error: 'Could not read this sheet: ' + r.error });
            const row = r.rows[0];
            if (!row) return sendJSON(res, 200, { ok: true, data: null, version: 0 });
            let data;
            try { data = JSON.parse(row.DataJson); }
            catch (e) { return sendJSON(res, 500, { error: 'The saved sheet could not be read (corrupt data).' }); }
            return sendJSON(res, 200, { ok: true, data, version: row.Version, updatedAt: row.UpdatedAt, updatedBy: row.UpdatedBy });
        }
        return readBody(req, (err, d) => {
            if (err || !d || typeof d.data !== 'object' || d.data === null || Array.isArray(d.data)) {
                return sendJSON(res, 400, { error: 'Nothing to save' });
            }
            const json = JSON.stringify(d.data);
            if (json.length > 500000) return sendJSON(res, 413, { error: 'This sheet is too large to save' });
            const base = parseInt(d.version, 10) || 0;
            const by = String(actorLabel(req)).slice(0, 100);
            const r = runSQL(MR_ENSURE + `SET NOCOUNT ON;
DECLARE @v INT = (SELECT Version FROM dbo.MonthlyReporting WHERE ${where});
IF @v IS NULL AND ${base} = 0
BEGIN
    INSERT INTO dbo.MonthlyReporting (Book, FiscalYear, DataJson, UpdatedBy) VALUES (N'${book}', N'${fy}', N${esc(json)}, N${esc(by)});
    SELECT 'MR_SAVED=1';
END
ELSE IF @v = ${base}
BEGIN
    UPDATE dbo.MonthlyReporting SET DataJson = N${esc(json)}, Version = @v + 1, UpdatedAt = SYSDATETIME(), UpdatedBy = N${esc(by)} WHERE ${where};
    SELECT 'MR_SAVED=' + CAST(@v + 1 AS VARCHAR(12));
END
ELSE SELECT 'MR_CONFLICT=' + CAST(ISNULL(@v, 0) AS VARCHAR(12));`);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (r.sqlError) return sendJSON(res, 500, { error: 'Could not save (someone may have saved at the same moment, try again): ' + r.sqlError });
            const saved = (r.data.match(/MR_SAVED=(\d+)/) || [])[1];
            if (saved) return sendJSON(res, 200, { success: true, version: parseInt(saved, 10) });
            if (/MR_CONFLICT=/.test(r.data)) {
                return sendJSON(res, 409, { error: 'Someone else saved this sheet after you opened it. Reload to see their changes, then enter yours again.' });
            }
            return sendJSON(res, 500, { error: 'The save did not confirm' });
        });
    }

    /* POST /api/history/end-date { id, lastDay } — enter that leaving date, once. */
    if (req.method === 'POST' && url === '/api/history/end-date') {
        if (!checkAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err || !d) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const r = history.setEndDate(d.id, d.lastDay, actorLabel(req));
            if (!r.ok) return sendJSON(res, r.status || 500, { error: r.error });
            return sendJSON(res, 200, { success: true });
        });
    }

    // POST run SQL (IT admin only — Clete, or the shared-password fallback)
    // Portal actions (SQL / deploy / restart) are intentionally OPEN — no auth. The
    // portal page's Deploy & Database panel is meant to work with no sign-in, so these
    // three endpoints deliberately carry no checkITAdmin guard.
    if (req.method === 'POST' && url === '/api/sql') {
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            if (!d.query) return sendJSON(res, 400, { error: 'No query provided' });
            const r = runSQL(d.query);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true, output: r.data });
        });
        return;
    }

    // POST deploy — pulls code only, no restart. OPEN (no auth): the portal Deploy button
    // is meant to work with no sign-in.
    if (req.method === 'POST' && url === '/api/deploy') {
        try {
            const out = execSync('"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fetch origin && "C:\\Program Files\\Git\\mingw64\\bin\\git.exe" reset --hard origin/master', { encoding: 'utf8', shell: 'cmd.exe', cwd: 'C:\\app' });
            console.log('[DEPLOY]', out);
            return sendJSON(res, 200, { success: true, output: out, message: 'Code updated. Static files active immediately. Restart server if server.js changed.' });
        } catch (e) {
            return sendJSON(res, 500, { error: e.message });
        }
    }

    // POST restart server. OPEN (no auth): the portal Restart button is meant to work
    // with no sign-in.
    if (req.method === 'POST' && url === '/api/restart') {
        sendJSON(res, 200, { success: true, message: 'Server restarting...' });
        setTimeout(() => {
            try {
                // Spawn a detached process that waits 2 seconds then starts the server
                const child = require('child_process').spawn('cmd.exe', ['/c', 'timeout /t 2 /nobreak >nul & cd /d C:\\app & Launch.bat'], {
                    detached: true,
                    stdio: 'ignore',
                    shell: false
                });
                child.unref();
            } catch(e) { console.error('[RESTART ERR]', e.message); }
            process.exit(0);
        }, 1000);
        return;
    }

    // POST summer program sign-up (public)
    if (req.method === 'POST' && url === '/api/summer') {
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const sql = `
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = 'SummerProgram')
                CREATE TABLE SummerProgram (
                    Id INT IDENTITY(1,1) PRIMARY KEY,
                    SubmittedAt DATETIME DEFAULT GETDATE(),
                    ParentFirstName NVARCHAR(100),
                    ParentLastName NVARCHAR(100),
                    ParentPhone NVARCHAR(30),
                    ChildFirstName NVARCHAR(100),
                    ChildLastName NVARCHAR(100),
                    ChildAge INT,
                    Days NVARCHAR(200)
                );
                INSERT INTO SummerProgram (ParentFirstName,ParentLastName,ParentPhone,ChildFirstName,ChildLastName,ChildAge,Days)
                VALUES (${esc(d.parentFirstName)},${esc(d.parentLastName)},${esc(d.parentPhone)},${esc(d.childFirstName)},${esc(d.childLastName)},${parseInt(d.childAge)||0},${esc(d.days)});`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // POST pre-enrollment form (public)
    if (req.method === 'POST' && url === '/api/preenrollment') {
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            /* The table-ensure (CREATE + ADD COLUMN guards) MUST run as its own batch,
               separately from and before the INSERT.

               The bug this fixes (found 11 Sep 2026, after 3 test submissions and every
               real one since Aug 2 silently vanished): the ensure block and the INSERT
               used to be one string, so runSQL sent them as ONE sqlcmd batch. SQL Server
               compiles a whole batch before running any of it, and the INSERT named
               columns (HouseholdSize, ChildStartDate, DaysRequested, ScreeningDelayNoEi,
               ParentEll, IncomeBelow50Fpl) that a fresh table did not yet have. That is a
               compile-time "Invalid column name", which fails the ENTIRE batch — so the
               ALTERs that would have added those columns never ran either, and nothing was
               inserted. sqlcmd still exits 0 on such a failure, so the endpoint reported
               {success:true} over a write that never happened.

               Splitting them means the columns exist before the INSERT is compiled. And
               below we now check sqlError, so a silent mid-batch failure can never again
               masquerade as success. */
            const ensureSql = `
                IF NOT EXISTS (
                    SELECT 1 FROM INFORMATION_SCHEMA.TABLES
                    WHERE TABLE_NAME = 'PreEnrollment'
                )
                CREATE TABLE PreEnrollment (
                    Id INT IDENTITY(1,1) PRIMARY KEY,
                    SubmittedAt DATETIME DEFAULT GETDATE(),
                    FirstName NVARCHAR(100),
                    LastName NVARCHAR(100),
                    Email NVARCHAR(200),
                    Address NVARCHAR(500),
                    City NVARCHAR(100),
                    Zip NVARCHAR(20),
                    Country NVARCHAR(100),
                    Phone NVARCHAR(30),
                    ChildrenInfo NVARCHAR(1000),
                    HouseholdIncome NVARCHAR(200),
                    PublicBenefits NVARCHAR(500),
                    Homeless NVARCHAR(10),
                    IEP NVARCHAR(10),
                    NoHSDiploma NVARCHAR(10),
                    TeenParent NVARCHAR(10),
                    BornOutsideUS NVARCHAR(10),
                    FosterAdopted NVARCHAR(10),
                    NonEnglishHome NVARCHAR(10),
                    ActiveMilitary NVARCHAR(10),
                    PriorEarlyLearning NVARCHAR(10),
                    BrightpointSubsidy NVARCHAR(10),
                    LivingSituation NVARCHAR(20),
                    EarlyIntervention NVARCHAR(10),
                    AbuseHistory NVARCHAR(10),
                    MentalIllness NVARCHAR(10)
                );
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='ChildName') ALTER TABLE PreEnrollment ADD ChildName NVARCHAR(200);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='ChildBirthDate') ALTER TABLE PreEnrollment ADD ChildBirthDate NVARCHAR(20);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='ChildStartDate') ALTER TABLE PreEnrollment ADD ChildStartDate NVARCHAR(20);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='HouseholdSize') ALTER TABLE PreEnrollment ADD HouseholdSize INT;
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='DcfsInvolvement') ALTER TABLE PreEnrollment ADD DcfsInvolvement NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='SubstanceAbuse') ALTER TABLE PreEnrollment ADD SubstanceAbuse NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='CaregiverOther') ALTER TABLE PreEnrollment ADD CaregiverOther NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='FamilyDeath') ALTER TABLE PreEnrollment ADD FamilyDeath NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='LowBirthWeight') ALTER TABLE PreEnrollment ADD LowBirthWeight NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='ParentIncarcerated') ALTER TABLE PreEnrollment ADD ParentIncarcerated NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='Score') ALTER TABLE PreEnrollment ADD Score INT DEFAULT 0;
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='WaitlistStatus') ALTER TABLE PreEnrollment ADD WaitlistStatus NVARCHAR(20) DEFAULT 'Pending';
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='AgeGroup') ALTER TABLE PreEnrollment ADD AgeGroup NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='DaysRequested') ALTER TABLE PreEnrollment ADD DaysRequested NVARCHAR(50);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='ScreeningDelayNoEi') ALTER TABLE PreEnrollment ADD ScreeningDelayNoEi NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='ParentEll') ALTER TABLE PreEnrollment ADD ParentEll NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='IncomeBelow50Fpl') ALTER TABLE PreEnrollment ADD IncomeBelow50Fpl NVARCHAR(10);
                IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='HomeLanguage') ALTER TABLE PreEnrollment ADD HomeLanguage NVARCHAR(60);
                ${preEnrollInterviewEnsureSQL()}`;
            // Parent Interview answers (not scored). Yes/No questions accept only Yes/No.
            const peAnswer = (key, type) => {
                const v = String(d[key] == null ? '' : d[key]).trim();
                if (type === 'NVARCHAR(10)') return (v === 'Yes' || v === 'No') ? v : '';
                return v.slice(0, 60);
            };
            const peInterviewCols = PE_INTERVIEW_COLUMNS.map(([c]) => c).join(',');
            const peInterviewVals = PE_INTERVIEW_COLUMNS.map(([, k, t]) => esc(peAnswer(k, t))).join(',');
            const insertSql = `
                INSERT INTO PreEnrollment (
                    FirstName,LastName,Email,Address,City,Zip,Country,Phone,
                    ChildrenInfo,ChildName,ChildBirthDate,ChildStartDate,AgeGroup,DaysRequested,HouseholdIncome,HouseholdSize,PublicBenefits,Homeless,IEP,
                    NoHSDiploma,TeenParent,BornOutsideUS,FosterAdopted,
                    NonEnglishHome,ActiveMilitary,PriorEarlyLearning,
                    BrightpointSubsidy,LivingSituation,EarlyIntervention,
                    AbuseHistory,MentalIllness,DcfsInvolvement,SubstanceAbuse,
                    CaregiverOther,FamilyDeath,LowBirthWeight,ParentIncarcerated,
                    ScreeningDelayNoEi,ParentEll,IncomeBelow50Fpl,HomeLanguage,Score,
                    ${peInterviewCols}
                ) VALUES (
                    ${esc(d.firstName)},${esc(d.lastName)},${esc(d.email)},
                    ${esc(d.address)},${esc(d.city)},${esc(d.zip)},${esc(d.country)},
                    ${esc(d.phone)},${esc(d.childrenInfo)},${esc(d.childName)},${esc(d.childBirthDate)},${esc(d.childStartDate)},${esc(d.ageGroup)},${esc(d.daysRequested||'')},
                    ${esc(d.householdIncome)},${parseInt(d.householdSize)||0},${esc(d.publicBenefits)},${esc(d.homeless)},${esc(d.iep)},
                    ${esc(d.noHSDiploma)},${esc(d.teenParent)},${esc(d.bornOutsideUS)},
                    ${esc(d.fosterAdopted)},${esc(d.nonEnglishHome)},${esc(d.activeMilitary)},
                    ${esc(d.priorEarlyLearning)},${esc(d.brightpointSubsidy)},
                    ${esc(d.livingSituation)},${esc(d.earlyIntervention)},
                    ${esc(d.abuseHistory)},${esc(d.mentalIllness)},
                    ${esc(d.dcfsInvolvement)},${esc(d.substanceAbuse)},
                    ${esc(d.caregiverOther)},${esc(d.familyDeath)},
                    ${esc(d.lowBirthWeight)},${esc(d.parentIncarcerated)},
                    ${esc(d.screeningDelayNoEi)},${esc(d.parentEll)},${esc(d.incomeBelow50Fpl)},${esc(d.homeLanguage)},
                    ${parseInt(d.score)||0},
                    ${peInterviewVals}
                );`;
            // 1. Make sure the table and every column exist. Its own batch, so the
            //    columns are committed before the INSERT below is compiled.
            const ensured = runSQL(ensureSql);
            if (!ensured.ok) return sendJSON(res, 500, { error: ensured.error });
            if (ensured.sqlError) {
                console.error('[PREENROLL] table-ensure failed:', ensured.sqlError);
                return sendJSON(res, 500, { error: 'Could not prepare the pre-enrollment table: ' + ensured.sqlError });
            }
            // 2. Insert the record. Check sqlError as well as ok, so a mid-batch SQL
            //    failure (which sqlcmd reports with exit 0) can never be reported as
            //    a successful save — the thing that hid every lost submission before.
            const r = runSQL(insertSql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (r.sqlError) {
                console.error('[PREENROLL] insert failed:', r.sqlError);
                return sendJSON(res, 500, { error: 'The submission was not saved: ' + r.sqlError });
            }
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // GET ISBE tracking data (internal - protected)
    if (req.method === 'GET' && url === '/api/isbe-tracking') {
        if (!checkClassroomAuth(req, res)) return;
        // Column list comes from ISBE_TRACKING_COLUMNS so the SELECT can never drift
        // out of step with the schema the way EnterSIS/RemoveFromSIS previously did.
        const select = ISBE_TRACKING_COLUMNS.map(c => `ISNULL(${c},0) AS ${c}`).join(',');
        const year = resolveSchoolYear(new URLSearchParams(req.url.split('?')[1] || '').get('year'));
        const sql = isbeTrackingEnsureSQL()
            + `SELECT StudentId,${select} FROM ISBETracking WHERE SchoolYear=${esc(year)}`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = r.data.trim().split('\n')
            .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()))
            .map(l => {
                const v = l.split('|').map(x => x.trim());
                const row = { StudentId: v[0] };
                ISBE_TRACKING_COLUMNS.forEach((c, i) => { row[c] = v[i + 1] === '1'; });
                return row;
            });
        return sendJSON(res, 200, rows);
    }

    /* ── Which per-child forms actually exist ──────────────────────────────
       GET /api/child-forms?year=YYYY-YYYY

       ISBETracking holds a tick per checklist column. A tick is set when a form is
       saved, but it is an independent boolean: nothing stops it being ticked by hand
       with no form behind it, and nothing unticks it if the record is later removed.
       So the roster could show a completed checklist for a file that has nothing in
       it — which is precisely the thing a monitoring visit looks for.

       This reports the other half: for each child, which forms have a record. The
       roster then shows "form on file" and "ticked by hand" as the different things
       they are, and the compliance panel can count real evidence rather than ticks.

       Keyed by ISBETracking column name so the client's registry maps straight onto
       a checkbox with nothing in between to get out of step.

       Every table is guarded on existing AND queried through EXEC. Deferred name
       resolution covers a missing table but not a missing column, so without the
       dynamic call a table that predates one of these columns would fail the whole
       batch rather than just its own line. */
    if (req.method === 'GET' && url === '/api/child-forms') {
        if (!checkClassroomAuth(req, res)) return;
        const year = resolveSchoolYear(new URLSearchParams(req.url.split('?')[1] || '').get('year'));

        // Field, table, date column, and any extra WHERE. Year is already validated
        // to \d{4}-\d{4} by resolveSchoolYear, so it is safe inside the quoted SQL.
        /* [field, table, dateCol, extraWhere, anyYear]. anyYear=true means the form
           is a once-per-child artefact, not a per-year one, so it counts as on file in
           EVERY year's roster — a Parent Interview done once should show green whatever
           year is in view. Everything else is legitimately per-year (a permission slip
           and screenings are redone each year), so they stay filtered to `year`. */
        const sources = [
            ['ParentInterview', 'ParentInterviews', 'InterviewDate', '', true],
            ['PermissionSlip', 'PermissionSlips', 'SignedDate', ''],
            ['BegASQ', 'ScreeningScores', 'ScreeningDate', " AND ScreeningType=''ASQ-3'' AND Period=''Beginning''"],
            ['EndASQ', 'ScreeningScores', 'ScreeningDate', " AND ScreeningType=''ASQ-3'' AND Period=''End''"],
            ['BegASE', 'ScreeningScores', 'ScreeningDate', " AND ScreeningType=''ASQ:SE-2'' AND Period=''Beginning''"],
            ['EndASE', 'ScreeningScores', 'ScreeningDate', " AND ScreeningType=''ASQ:SE-2'' AND Period=''End''"],
            // The PFA Exit Interview has no table of its own: its evidence IS the signed
            // PDF, so a filed ChildSignatures row (FormField='ExitInterview') is the
            // "on file" record. This makes hasForm('ExitInterview') true for a signed
            // child regardless of program, so the pill reads as real evidence, not just
            // a tick.
            ['ExitInterview', 'ChildSignatures', 'SignedAt', " AND FormField=''ExitInterview''"]
        ];

        /* The PICC document forms come from their own declaration rather than being
           listed again here, so adding a seventh form needs no change in this handler.
           Its date is the first column named like a date; a form without one still
           reports as present, just undated. */
        Object.keys(PI_DOC_FORMS).forEach(k => {
            const cfg = PI_DOC_FORMS[k];
            const dateCol = (cfg.columns.find(([name]) => /Date$/.test(name)) || [null])[0];
            sources.push([cfg.trackingColumn, cfg.table, dateCol, '']);
        });

        // Tables touched here get the SchoolYear migration first, for the same reason
        // every other reader does: without it an older table fails forever.
        const tables = [...new Set(sources.map(([, table]) => table))];
        let sql = childSignatureEnsureSQL() + childFileEnsureSQL() + tables.map(t => schoolYearColumnSQL(t)).join('')
            + `IF OBJECT_ID('tempdb..#cf') IS NOT NULL DROP TABLE #cf;
CREATE TABLE #cf (Field NVARCHAR(60), StudentId INT, Dt NVARCHAR(40));
`;
        sources.forEach(([field, table, dateCol, extra, anyYear]) => {
            const dateExpr = dateCol ? `ISNULL(CAST(${dateCol} AS NVARCHAR(40)),'''')` : `''''`;
            // Quotes are doubled once, because these strings are read by SQL Server
            // one level deep inside EXEC. Doubling twice makes the year literal
            // '' + 2026-2027 + '' and the batch fails to parse.
            // A once-per-child form (anyYear) is not filtered by year, so it reports as
            // on file in whatever year the roster is showing; a child can have at most
            // one, so no year filter is needed to disambiguate.
            const whereClause = anyYear ? (extra ? `WHERE 1=1${extra}` : '') : `WHERE SchoolYear=''${year}''${extra}`;
            sql += `IF EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='${table}')
    EXEC('INSERT INTO #cf (Field,StudentId,Dt) SELECT ''${field}'', StudentId, ${dateExpr} FROM ${table} ${whereClause}');
`;
        });
        /* A signed/scanned Parent Interview is evidence on its own. Include it directly
           from ChildFiles across all years, so future uploads no longer need a fake,
           mostly-empty ParentInterviews row just to turn the checklist green. */
        sql += `INSERT INTO #cf (Field,StudentId,Dt)
SELECT 'ParentInterview',StudentId,ISNULL(CONVERT(NVARCHAR(40),UploadedAt,120),'')
FROM ChildFiles WHERE FormField='ParentInterview' AND Kind='interviewform';
`;
        /* "ParentInterviewSigned": the saved interview carries a parent signature, either
           typed/portal-signed into the row or drawn on the pad (ChildSignatures). A
           ParentInterviews row on its own is only a draft: staff pressing Save with the
           pre-enrollment answers pre-filled creates one, and so did every older code path.
           ChildForms.state() turns the Parent Interview green only for a scan or a signed
           row; an unsigned row reads amber. Once per child, so never year-filtered. */
        sql += `IF EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ParentInterviews')
    EXEC('INSERT INTO #cf (Field,StudentId,Dt) SELECT ''ParentInterviewSigned'', StudentId, ISNULL(CAST(InterviewDate AS NVARCHAR(40)),'''') FROM ParentInterviews WHERE NULLIF(LTRIM(RTRIM(ISNULL(CAST(ParentSignature AS NVARCHAR(MAX)),''''))),'''') IS NOT NULL');
INSERT INTO #cf (Field,StudentId,Dt)
SELECT 'ParentInterviewSigned',StudentId,ISNULL(CONVERT(NVARCHAR(40),SignedAt,120),'')
FROM ChildSignatures WHERE FormField='ParentInterview' AND Role='parent';
`;
        // MAX picks a date over a blank one where a child somehow has two rows.
        sql += `SELECT Field, StudentId, MAX(Dt) AS Dt FROM #cf GROUP BY Field, StudentId;
DROP TABLE #cf;`;

        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });

        const forms = {};
        r.data.trim().split('\n').forEach(l => {
            // Data lines only: "<Field> | <StudentId> | <Dt>".
            const v = l.split('|').map(x => x.trim());
            if (v.length < 2 || !/^\d+$/.test(v[1])) return;
            if (!forms[v[1]]) forms[v[1]] = {};
            forms[v[1]][v[0]] = { on: true, date: v[2] || '' };
        });
        return sendJSON(res, 200, { year: year, forms: forms });
    }

    /* ── Filing a signed form ─────────────────────────────────────────────
       POST /api/child-signed-form

       An unsigned form is work in progress: its content lives in its own table and
       shows on the roster. Nothing goes into the child's folder, because a half
       finished document is not evidence.

       Once it is signed, THE WHOLE FORM is written into the child's folder as a PDF,
       with the signatures drawn on it. That is the artefact a monitor reviews, and
       it is the same thing that would have been produced by printing the form,
       signing it and scanning it back in — without the paper.

       A PDF rather than the signature image on its own: a signature in a folder with
       no form around it proves nothing. A PDF rather than a database column: a
       monitor reviewing the folder can open it, and the sqlcmd transport moves long
       values in 200-character chunks, so an embedded document would be hundreds of
       rows on every read.

       ChildSignatures stores one row per signing role, both pointing at the same
       PDF. Nothing is overwritten: re-signing writes a new PDF and re-points the
       rows, so every version that was ever signed stays on disk. */
    if (req.method === 'POST' && url === '/api/child-signed-form') {
        if (!checkClassroomAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            /* Delegates to the shared fileChildSignedForm() — the SAME code the parent
               portal uses — so there is one implementation of filing, Option-A reuse of
               existing signatures when editing, and clearedRoles un-signing. This used
               to be a second, divergent copy of that logic that lacked the clear/reuse
               handling, which is why clearing a signature here never stuck. */
            const out = fileChildSignedForm(d);
            return sendJSON(res, out.status, out.body);
        });
        return;
    }

    /* ── Filing a signed PROGRAM-LEVEL monitoring form ────────────────────
       POST /api/monitoring-signed-form

       The sibling of /api/child-signed-form, but for the program's own monitoring
       documents rather than a child's. Where a permission slip is one PDF per child
       in the "Child or Family Files" folder, a monitoring form (e.g. the weighted
       eligibility form, an exit-interview template) is ONE document per program that
       lives loose in the living "PFA Monitoring Visit" / "PI Monitoring Visit" folder
       and is attributed to a checklist item purely by its filename beginning
       "Item N - ...". So this generates the same signed PDF via buildFormPdf, but
       files it into the visit folder with an "Item N - <title>" name — which means
       the next doc-index picks it up as evidence for that item automatically, with no
       new table. Re-filing writes a fresh dated copy; nothing is overwritten. */
    if (req.method === 'POST' && url === '/api/monitoring-signed-form') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });

            const program = d.program === 'PI' ? 'PI' : 'PFA';
            const programFolder = program === 'PFA' ? 'Preschool for All' : 'Birth to Three';
            // The item number the document evidences, normalised to a bare integer so
            // the filename "Item N - ..." parses cleanly back to ItemN on the next index.
            const itemNum = String(d.item || '').replace(/[^0-9]/g, '');
            if (!itemNum) return sendJSON(res, 400, { error: 'An item number is required' });
            const title = String(d.formTitle || ('Item ' + itemNum)).trim();
            const year = resolveSchoolYear(d.year);

            // Same signature contract as the child form: JPEG data URLs, capped.
            const incoming = Array.isArray(d.signatures) ? d.signatures : [];
            const signatures = [];
            for (const s of incoming) {
                const m = String(s.dataUrl || '').match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
                if (!m) return sendJSON(res, 400, { error: 'Expected a JPEG signature' });
                const bytes = Buffer.from(m[1], 'base64');
                if (!bytes.length) return sendJSON(res, 400, { error: 'A signature was empty' });
                if (bytes.length > 2 * 1024 * 1024) {
                    return sendJSON(res, 413, { error: 'A signature image is unreasonably large' });
                }
                signatures.push({ role: String(s.role || 'staff'), label: String(s.label || ''),
                                  name: String(s.name || ''), date: String(s.date || ''), jpeg: bytes });
            }

            // Resolve the living visit folder (or the newest year-named one) on disk.
            const DR = findDocRoot();
            if (!DR) return sendJSON(res, 400, { error: 'The document library is not reachable from the server.' });
            const folderName = newestVisitFolder(DR, programFolder);
            if (!folderName) {
                return sendJSON(res, 400, { error: 'No monitoring visit folder found for ' + program + '.' });
            }
            const folderPath = path.join(DR, programFolder, folderName);

            let pdf;
            try {
                pdf = buildFormPdf({
                    title: title,
                    subtitle: 'Children of Promise LLC \u2014 '
                        + (program === 'PFA' ? 'Preschool for All' : 'Prevention Initiative')
                        + ' \u2014 ' + year,
                    rows: Array.isArray(d.rows) ? d.rows : [],
                    blocks: Array.isArray(d.blocks) ? d.blocks : [],
                    signatures: signatures,
                    footer: 'Completed and signed electronically in the Children of Promise staff portal on '
                        + new Date().toLocaleString('en-US')
                });
            } catch (e) {
                return sendJSON(res, 400, { error: 'Could not build the document: ' + e.message });
            }

            // "Item N - <title> - signed <date>.pdf" so docItemNumberFromFile attributes
            // Filename prefix must match how the indexer attributes loose files to a
            // checklist item: PFA uses "Item N", PI uses its own "PI N" keys. Getting
            // this wrong files valid evidence under an item number nothing reads.
            const safe = s => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
            const stamp = new Date().toISOString().slice(0, 10);
            const titleNoItem = safe(title).replace(/^(Item|PI|CB)\s*\d+\s*[-\u2013]\s*/i, '');
            const prefix = program === 'PFA' ? ('Item ' + itemNum) : ('PI' + itemNum);
            const base = prefix + ' - ' + (titleNoItem || 'Form') + ' - signed ' + stamp;
            let target = path.join(folderPath, base + '.pdf');
            let n = 2;
            while (fs.existsSync(target) && n < 50) {
                target = path.join(folderPath, base + ' (' + n + ').pdf');
                n++;
            }
            try {
                fs.writeFileSync(target, pdf);
            } catch (e) {
                console.error('[MONITORING FORM]', e.message);
                return sendJSON(res, 500, { error: 'Could not write the signed document' });
            }
            invalidateDocCache();   // new monitoring-form PDF filed — refresh the scan cache
            const rel = path.relative(DR, target).replace(/\\/g, '/');
            console.log('[MONITORING FORM] ' + pdf.length + ' bytes -> ' + rel);
            return sendJSON(res, 200, {
                success: true, relPath: rel, name: path.basename(target), bytes: pdf.length
            });
        });
        return;
    }

    /* ── CACFP annual training: file a signed session, and list filed sessions ──
       POST /api/cacfp-training

       The Food Program's annual CACFP + civil-rights training (ISBE Form 67-25) is a
       CENTRE-level document, not a child's. Staff sign the training sheet on screen —
       the instructor and each attendee — and this stores the training DATA: the date,
       instructor, attendee names, and each signature as a JPEG under a centre-level
       "Food Program" folder, plus a CacfpTraining row. No PDF is built. The handout
       reopens the session by id and re-renders the SAME pretty page (signatures shown)
       to print from the browser, so the HTML is the record and the row is how we find
       it again (the Food Program folder is not auto-indexed). */
    if (req.method === 'POST' && url === '/api/cacfp-training') {
        // Any signed-in staff member may record a training (teachers included) — a
        // training session is ordinary programme paperwork, not a centre-admin control.
        if (!checkClassroomAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });

            /* No PDF is built. We store the training DATA — date, instructor, attendee
               names, and each signature as a JPEG on disk — so the handout can reopen
               the session and re-render the SAME pretty page (signatures shown) to print
               from the browser. An optional id UPDATES an existing session (to finish
               signing later): prior signatures are kept and newly-drawn ones appended. */
            const id = parseInt(d.id, 10) || 0;
            const trainingDate = String(d.trainingDate || '').trim() || new Date().toISOString().slice(0, 10);
            const instructor = String(d.instructor || '').trim();

            // Incoming signatures: a dataUrl means a freshly-drawn image to save; an
            // { existing:true } entry (with no dataUrl) means "keep the one already on
            // file", carried by role+name so a reopen+resave does not lose it.
            /* The roster is the unit of data, and a signature is an OPTIONAL attribute of
               a roster member. Each incoming entry is one of three things:
                 - fresh    : has a dataUrl → a newly drawn signature to write to disk
                 - existing : { existing:true } → keep the signature already on file
                 - unsigned : a name only (no dataUrl, not existing) → on the roster but
                              not yet signed. This is the case that was being dropped and
                              is exactly how a name typed ahead of signing is remembered. */
            const incoming = Array.isArray(d.signatures) ? d.signatures : [];
            const fresh = [];        // { role, name, jpeg }
            const keepExisting = []; // { role, name } to preserve from the prior record
            const unsigned = [];     // { role, name } on the roster, no signature yet
            for (const s of incoming) {
                const role = String(s.role || 'attendee');
                const name = String(s.name || '').trim();
                if (s.existing) { keepExisting.push({ role: role, name: name }); continue; }
                if (s.unsigned || !s.dataUrl) {
                    // A roster member with no signature. Only meaningful if it has a name;
                    // a blank, unsigned row is nothing and is ignored.
                    if (name) unsigned.push({ role: role, name: name });
                    continue;
                }
                const m = String(s.dataUrl || '').match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
                if (!m) return sendJSON(res, 400, { error: 'Expected a JPEG signature' });
                const bytes = Buffer.from(m[1], 'base64');
                if (!bytes.length) return sendJSON(res, 400, { error: 'A signature was empty' });
                if (bytes.length > 2 * 1024 * 1024) {
                    return sendJSON(res, 413, { error: 'A signature image is unreasonably large' });
                }
                fresh.push({ role: role, name: name, jpeg: bytes });
            }

            const DR = findDocRoot();
            if (!DR) return sendJSON(res, 400, { error: 'The document library is not reachable from the server.' });
            const folder = foodProgramFolder();
            if (folder.error) return sendJSON(res, 400, { error: folder.error });

            /* Prior signatures, when updating an existing session. Kept so a reopen that
               adds one more attendee does not drop the ones already captured. */
            let priorSigs = [];
            if (id) {
                const prev = runSQLRows(
                    `SELECT TOP 1 ISNULL(Signatures,'') AS Signatures FROM CacfpTraining WHERE Id=${id}`,
                    cacfpTrainingEnsureSQL());
                if (prev.ok && prev.rows.length && prev.rows[0].Signatures) {
                    try { priorSigs = JSON.parse(prev.rows[0].Signatures) || []; } catch (e) { priorSigs = []; }
                }
            }

            // Signature images live in a per-session folder under Food Program/Signatures.
            const safe = s => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
            const sigRoot = path.join(folder.path, 'Signatures');
            try { fs.mkdirSync(sigRoot, { recursive: true }); } catch (e) { /* created on first write below */ }

            /* Build the final ROSTER. Each entry is { role, name, relPath } where relPath
               is the signature image, or null for a roster member not yet signed. Order
               of precedence for a given role+name:
                 1. a fresh draw (written to disk below) — a new signature always wins;
                 2. an existing signature kept by reference (reopened, untouched);
                 3. an unsigned roster member (name typed, no signature yet).
               Matching is by role + lowercased name, so a person is one roster row whether
               or not they have signed. This is what makes "type the names, sign later,
               from any device" work: an unsigned name is first-class data, not discarded. */
            const key = (role, name) => role + '|' + String(name || '').toLowerCase();
            const freshKeys = new Set(fresh.map(f => key(f.role, f.name)));
            const keepKeys = new Set(keepExisting.map(k => key(k.role, k.name)));
            const seen = new Set();
            const finalSigs = [];

            // 1) Fresh draws — write the image and record its path. Written first so their
            //    keys are reserved and nothing below can duplicate the person.
            const sessionTag = safe(trainingDate) + ' - ' + Date.now().toString(36);
            const sessionDir = path.join(sigRoot, sessionTag);
            if (fresh.length) {
                try { fs.mkdirSync(sessionDir, { recursive: true }); }
                catch (e) { return sendJSON(res, 500, { error: 'Could not create the signatures folder: ' + e.message }); }
            }
            let wi = 0;
            for (const f of fresh) {
                wi += 1;
                const fname = (safe(f.role) || 'sig') + ' - ' + (safe(f.name) || wi) + '.jpg';
                const abs = path.join(sessionDir, fname);
                try { fs.writeFileSync(abs, f.jpeg); }
                catch (e) { return sendJSON(res, 500, { error: 'Could not save a signature image: ' + e.message }); }
                const k = key(f.role, f.name);
                if (seen.has(k)) continue;
                seen.add(k);
                finalSigs.push({ role: f.role, name: f.name, relPath: path.relative(DR, abs).replace(/\\/g, '/') });
            }

            // 2) Prior signatures the client asked to keep (reopened + untouched), as long
            //    as a fresh draw did not already supersede the same person.
            priorSigs.forEach(p => {
                const k = key(p.role, p.name);
                if (seen.has(k)) return;
                // Only carry forward a prior SIGNED entry here; prior unsigned names are
                // re-sent by the client as unsigned entries and handled in step 3.
                if (!p.relPath) return;
                if (freshKeys.has(k)) return;
                // Keep by reference if the client sent it as existing, OR unconditionally
                // when updating (a reopen that just adds a name must not drop a signature).
                if (keepKeys.has(k) || id) { seen.add(k); finalSigs.push({ role: p.role, name: p.name, relPath: p.relPath }); }
            });

            // 3) Unsigned roster members — a name with no signature yet. relPath null.
            unsigned.forEach(u => {
                const k = key(u.role, u.name);
                if (seen.has(k)) return;
                seen.add(k);
                finalSigs.push({ role: u.role, name: u.name, relPath: null });
            });

            // Also fold in any plainly typed attendee names passed in d.attendees (a belt
            // to the unsigned braces above, so a name can never be lost on the way in).
            (Array.isArray(d.attendees) ? d.attendees : []).forEach(nm => {
                const name = String(nm || '').trim();
                if (!name) return;
                const k = key('attendee', name);
                if (seen.has(k)) return;
                seen.add(k);
                finalSigs.push({ role: 'attendee', name: name, relPath: null });
            });

            // A completely empty form (no instructor, no names, no signatures) is nothing
            // to save. A names-only roster IS worth saving — that is the setup-ahead case.
            const hasAnything = finalSigs.length > 0 || String(instructor || '').trim();
            if (!hasAnything) {
                return sendJSON(res, 400, { error: 'Add the instructor or at least one attendee name before saving.' });
            }

            // Derived columns for the list view: every attendee on the roster (signed or
            // not), and how many of them have actually signed so the list can show "X of Y".
            const attendeeEntries = finalSigs.filter(s => s.role !== 'instructor' && s.name);
            const attendeeNames = [];
            attendeeEntries.forEach(s => { if (attendeeNames.indexOf(s.name) === -1) attendeeNames.push(s.name); });
            const signedCount = finalSigs.filter(s => s.relPath).length;

            const sigsJson = JSON.stringify(finalSigs);
            const attendeesCol = attendeeNames.join('; ');
            invalidateDocCache();

            let sql = cacfpTrainingEnsureSQL();
            if (id) {
                sql += `UPDATE CacfpTraining SET TrainingDate=${esc(trainingDate)},Instructor=${esc(instructor)},`
                    + `Attendees=${esc(attendeesCol)},AttendeeCount=${attendeeNames.length},Signatures=${esc(sigsJson)} `
                    + `WHERE Id=${id}; SELECT ${id} AS Id;`;
            } else {
                sql += `INSERT INTO CacfpTraining (TrainingDate,Instructor,Attendees,AttendeeCount,Signatures,CreatedAt)
VALUES (${esc(trainingDate)},${esc(instructor)},${esc(attendeesCol)},${attendeeNames.length},${esc(sigsJson)},GETDATE());
SELECT CAST(SCOPE_IDENTITY() AS INT) AS Id;`;
            }
            const r = runSQL(sql);
            if (!r.ok || r.sqlError) {
                return sendJSON(res, 500, { error: 'Could not save the training: ' + (r.error || r.sqlError) });
            }
            // SCOPE_IDENTITY / the echoed id comes back as the first standalone integer.
            const idLine = String(r.data || '').split('\n').map(l => l.trim()).find(l => /^\d+$/.test(l));
            const savedId = idLine ? parseInt(idLine, 10) : (id || 0);
            console.log('[CACFP TRAINING] saved #' + savedId + ' (' + attendeeNames.length + ' on roster, ' + signedCount + ' signed)');
            return sendJSON(res, 200, {
                success: true, id: savedId,
                attendeeCount: attendeeNames.length,
                signedCount: signedCount,
                signatureCount: signedCount
            });
        });
        return;
    }

    /* GET /api/cacfp-training/:id — one session's full data, so the handout can reopen
       it and re-render the pretty page (instructor + attendee names, signatures shown).
       Signature images are fetched by the page via /api/doc-file?path=relPath. */
    const cacfpOne = url.match(/^\/api\/cacfp-training\/(\d+)$/);
    if (req.method === 'GET' && cacfpOne) {
        if (!checkClassroomAuth(req, res)) return;
        const id = parseInt(cacfpOne[1], 10);
        const r = runSQLRows(
            `SELECT TOP 1 Id, ISNULL(CONVERT(NVARCHAR(10),TrainingDate,120),'') AS TrainingDate,
                    ISNULL(Instructor,'') AS Instructor, ISNULL(Signatures,'') AS Signatures
             FROM CacfpTraining WHERE Id=${id}`, cacfpTrainingEnsureSQL());
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        if (!r.rows.length) return sendJSON(res, 404, { error: 'That training is not on file.' });
        const row = r.rows[0];
        let sigs = [];
        try { sigs = row.Signatures ? JSON.parse(row.Signatures) : []; } catch (e) { sigs = []; }
        return sendJSON(res, 200, {
            id: id,
            trainingDate: row.TrainingDate || '',
            instructor: row.Instructor || '',
            signatures: sigs      // [{ role, name, relPath }]
        });
    }

    /* GET /api/cacfp-training — the filed CACFP training sessions, newest first, so the
       Food Program page can list them; each opens as the HTML handout (?id=<n>). */
    if (req.method === 'GET' && url === '/api/cacfp-training') {
        // Same tier as save / doc-file: any signed-in staff member may see the trainings.
        if (!checkClassroomAuth(req, res)) return;
        const r = runSQLRows(
            `SELECT Id, ISNULL(CONVERT(NVARCHAR(10),TrainingDate,120),'') AS TrainingDate,
                    ISNULL(Instructor,'') AS Instructor, ISNULL(Attendees,'') AS Attendees,
                    ISNULL(AttendeeCount,0) AS AttendeeCount, ISNULL(Signatures,'') AS Signatures,
                    ISNULL(CONVERT(NVARCHAR(20),CreatedAt,120),'') AS CreatedAt
             FROM CacfpTraining ORDER BY TrainingDate DESC, Id DESC`,
            cacfpTrainingEnsureSQL());
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        // Derive how many attendees have actually signed, so the list can show "X of Y
        // signed" progress. Then drop the (large) Signatures blob from the list payload.
        const trainings = r.rows.map(t => {
            let signed = 0;
            try {
                const arr = t.Signatures ? JSON.parse(t.Signatures) : [];
                signed = arr.filter(s => s.role !== 'instructor' && s.relPath).length;
            } catch (e) { signed = 0; }
            const out = Object.assign({}, t, { SignedCount: signed });
            delete out.Signatures;
            return out;
        });
        return sendJSON(res, 200, { trainings: trainings });
    }

    /* DELETE /api/cacfp-training/:id — remove a session. Its signature images are
       archived (moved under Food Program/_Archive, never deleted), and the record is
       dropped so it leaves the list. Centre-admin only. */
    const cacfpDel = url.match(/^\/api\/cacfp-training\/(\d+)$/);
    if (req.method === 'DELETE' && cacfpDel) {
        if (!checkAuth(req, res)) return;
        const id = parseInt(cacfpDel[1], 10);
        if (!id) return sendJSON(res, 400, { error: 'Which training?' });

        const row = runSQLRows(
            `SELECT TOP 1 Id, ISNULL(Signatures,'') AS Signatures FROM CacfpTraining WHERE Id=${id}`,
            cacfpTrainingEnsureSQL());
        if (!row.ok) return sendJSON(res, 500, { error: row.error });
        if (!row.rows.length) return sendJSON(res, 404, { error: 'That training is not on file.' });
        let sigs = [];
        try { sigs = row.rows[0].Signatures ? JSON.parse(row.rows[0].Signatures) : []; } catch (e) { sigs = []; }

        // Archive each signature image (move, never delete).
        let archived = 0;
        const DR = findDocRoot();
        if (DR) {
            const archiveDir = path.join(DR, FOOD_PROGRAM_ROOT_FOLDER, DOC_ARCHIVE_DIR, 'Signatures ' + id);
            sigs.forEach(s => {
                const full = s.relPath ? resolveDocPath(s.relPath) : null;
                if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) return;
                try {
                    fs.mkdirSync(archiveDir, { recursive: true });
                    let target = path.join(archiveDir, path.basename(full));
                    if (fs.existsSync(target)) {
                        const ext = path.extname(target);
                        target = target.slice(0, -ext.length) + ' (' + Date.now().toString(36) + ')' + ext;
                    }
                    try { fs.renameSync(full, target); }
                    catch (e) { fs.copyFileSync(full, target); fs.unlinkSync(full); }
                    archived += 1;
                } catch (e) { console.warn('[CACFP TRAINING] archive failed for #' + id + ': ' + e.message); }
            });
        }

        const del = runSQL(`DELETE FROM CacfpTraining WHERE Id=${id};`);
        if (!del.ok || del.sqlError) return sendJSON(res, 500, { error: del.error || del.sqlError });
        invalidateDocCache();
        console.log('[CACFP TRAINING] removed #' + id + ' (' + archived + ' signatures archived)');
        return sendJSON(res, 200, { success: true, archived: archived });
    }

    /* Every captured signature for a year, without the images: the roster needs to
       know which forms are signed, not what the signatures look like. */
    if (req.method === 'GET' && url === '/api/child-signatures') {
        if (!checkClassroomAuth(req, res)) return;
        const year = resolveSchoolYear(new URLSearchParams(req.url.split('?')[1] || '').get('year'));
        const r = runSQLRows(
            `SELECT StudentId, FormField, Role, SignedName, RelPath, ISNULL(SigImagePath,'') AS SigImagePath,
                    CONVERT(NVARCHAR(20), SignedAt, 120) AS SignedAt
             FROM ChildSignatures WHERE SchoolYear=${esc(year)}`,
            childSignatureEnsureSQL());
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        return sendJSON(res, 200, { year: year, signatures: r.rows });
    }

    /* ── Uploading a child's scanned evidence ─────────────────────────────
       POST /api/child-file-upload?studentId=&field=&kind=

       For the artefacts that are scanned or photographed rather than signed in the
       app: school-year ASQ/ASE questionnaires (kind 'questionnaire'), each child's
       initial-ever ASQ/ASE evidence (kinds 'initialasq'/'initialase'), and report cards
       (kind 'report'). The file lands in the child's permanent folder and a ChildFiles
       row identifies its purpose so the roster and future export do not infer meaning
       from the filename.

       Report cards and dedicated initial assessments are the whole requirement for
       their respective pill, so those uploads tick that checklist column. A school-year
       screening questionnaire is only one part of Beg/End ASQ/ASE completion and never
       implies that it is the child's initial-ever assessment. */
    if (req.method === 'POST' && url.startsWith('/api/child-file-upload')) {
        if (!checkClassroomAuth(req, res)) return;
        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        const studentId = parseInt(qs.get('studentId') || 0, 10);
        const field = String(qs.get('field') || '').trim();
        const kind = String(qs.get('kind') || '').trim().toLowerCase();
        if (!studentId) return sendJSON(res, 400, { error: 'Which child?' });

        /* Item 2 child-file documents (birth certificate, immunisations, income proof,
           etc.) attach to the SAME child folder as everything else, but they are not
           checklist forms — so they use the sentinel field "ChildDoc" and a doc key as
           the kind, bypassing the tracking-column validation the forms need. */
        const isChildDoc = field === 'ChildDoc';
        if (!isChildDoc) {
            if (!ISBE_TRACKING_COLUMNS.includes(field)) {
                return sendJSON(res, 400, { error: 'Unknown form: ' + field });
            }
            // A school-year questionnaire belongs to a screening column. Initial-ever
            // ASQ/ASE evidence uses distinct field/kind pairs so it cannot be inferred
            // from whichever questionnaire happens to be this year's beginning upload.
            const SCREENING = ['BegASQ', 'BegASE', 'EndASQ', 'EndASE'];
            // Fall, Winter, Spring. Field names are historical — see REPORT_CARDS in
            // child-forms.js for which field is which term.
            const REPORTS = ['FallReport', 'MidYearReport', 'EndYearReport'];
            if (kind === 'questionnaire' && SCREENING.indexOf(field) === -1) {
                return sendJSON(res, 400, { error: 'A questionnaire attaches to an ASQ or ASE column.' });
            }
            if (kind === 'initialasq' && field !== 'FamilyCenteredAssessment') {
                return sendJSON(res, 400, { error: 'Initial ASQ evidence attaches to Family Assessment.' });
            }
            if (kind === 'initialase' && field !== 'FamilyGoalPlan') {
                return sendJSON(res, 400, { error: 'Initial ASE evidence attaches to Family Goal Plan.' });
            }
            if (kind === 'report' && REPORTS.indexOf(field) === -1) {
                return sendJSON(res, 400, { error: 'A report card attaches to a report-card column.' });
            }
            // A returning family who pre-dates the online form still hands in the paper
            // Parent Interview Form; the scan IS the evidence, so it attaches to the
            // ParentInterview column and ticks it (see below). kind 'interviewform'.
            if (kind === 'interviewform' && field !== 'ParentInterview') {
                return sendJSON(res, 400, { error: 'A scanned interview form attaches to the Parent Interview column.' });
            }
            if (kind !== 'questionnaire' && kind !== 'initialasq' && kind !== 'initialase'
                    && kind !== 'report' && kind !== 'interviewform') {
                return sendJSON(res, 400, { error: 'Unknown upload kind.' });
            }
        } else if (!CHILD_DOC_KEYS[kind]) {
            return sendJSON(res, 400, { error: 'Unknown child-file document: ' + kind });
        }

        // Program, name and (for the folder) the year come from the child's record,
        // not the request, so the file cannot be filed against the wrong program.
        const who = runSQLRows(
            `SELECT ISNULL(First_Name,'') AS First_Name, ISNULL(Last_Name,'') AS Last_Name,
                    ISNULL(PFA_PI_na,'') AS PFA_PI_na
             FROM rptMasterEnrollment WHERE Id=${studentId}`);
        if (!who.ok) return sendJSON(res, 500, { error: who.error });
        if (!who.rows.length) return sendJSON(res, 404, { error: 'Child record not found.' });
        const child = who.rows[0];
        const program = String(child.PFA_PI_na).toUpperCase() === 'PFA' ? 'PFA' : 'PI';
        const childName = (child.Last_Name + ', ' + child.First_Name).trim();
        const year = resolveSchoolYear(qs.get('year'));

        /* Into the child's own permanent folder, split by responsibility: a ChildDoc
           (birth cert, physical, income proof, etc.) is administrative; a screening
           questionnaire or a report-card scan is a teacher/classroom artefact. Never a
           monitoring-visit folder — an uploaded scan belongs to the child and must not
           fail to file because a visit for the year is not set up. */
        const folder = childSubFolder(studentId, isChildDoc ? 'Administrative' : 'Teacher');
        if (folder.error) return sendJSON(res, 400, { error: folder.error });

        let chunks = [];
        let total = 0;
        let tooBig = false;
        req.on('data', chunk => {
            total += chunk.length;
            if (total > STAFF_UPLOAD_MAX_BYTES) { tooBig = true; return; }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooBig) {
                return sendJSON(res, 413, {
                    error: 'That file is over 15 MB. A scan saved as a PDF is usually well under.'
                });
            }
            const buf = Buffer.concat(chunks);
            const boundary = (req.headers['content-type'] || '').split('boundary=')[1];
            if (!boundary) return sendJSON(res, 400, { error: 'No file was received.' });

            const parts = buf.toString('binary').split('--' + boundary);
            for (const part of parts) {
                if (!part.includes('filename=')) continue;
                const nameMatch = part.match(/filename="([^"]+)"/);
                if (!nameMatch || !nameMatch[1]) continue;
                const ext = path.extname(nameMatch[1]).toLowerCase();
                if (!STAFF_UPLOAD_EXTS.includes(ext)) {
                    return sendJSON(res, 400, {
                        error: 'Please send a PDF or a photo (' + STAFF_UPLOAD_EXTS.join(', ') + ').'
                    });
                }
                const headerEnd = part.indexOf('\r\n\r\n');
                if (headerEnd < 0) continue;
                const fileData = Buffer.from(part.slice(headerEnd + 4, part.lastIndexOf('\r\n')), 'binary');
                if (!fileData.length) return sendJSON(res, 400, { error: 'That file was empty.' });

                // A readable label for the file, so the folder is legible without the app.
                const LABELS = {
                    BegASQ: 'Beginning ASQ-3 questionnaire', EndASQ: 'End ASQ-3 questionnaire',
                    BegASE: 'Beginning ASQ SE-2 questionnaire', EndASE: 'End ASQ SE-2 questionnaire',
                    FamilyCenteredAssessment: 'Initial ASQ-3 - Family Assessment evidence',
                    FamilyGoalPlan: 'Initial ASQ SE-2 - Family Goal Plan evidence',
                    // Filed-document names follow the TERM, not the historical field name.
                    FallReport: 'Fall Report Card',
                    MidYearReport: 'Winter Report Card', EndYearReport: 'Spring Report Card',
                    ParentInterview: 'Parent Interview Form'
                };
                const label = isChildDoc ? (CHILD_DOC_KEYS[kind] || kind) : (LABELS[field] || field);
                const safe = s => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
                const stamp = new Date().toISOString().slice(0, 10);
                let base = [safe(childName) || ('Student ' + studentId), safe(label), year, 'uploaded ' + stamp]
                    .join(' - ');
                let fileName = base + ext;
                let target = path.join(folder.path, fileName);
                let n = 2;
                while (fs.existsSync(target) && n < 50) {
                    fileName = base + ' (' + n + ')' + ext;
                    target = path.join(folder.path, fileName);
                    n++;
                }
                try {
                    fs.writeFileSync(target, fileData);
                } catch (e) {
                    console.error('[CHILD FILE]', e.message);
                    return sendJSON(res, 500, { error: 'Could not save it: ' + e.message });
                }
                // A new file in the library — drop the scan cache so the roster's next
                // doc-index / weighted-eligibility read reflects it immediately.
                invalidateDocCache();
                const rel = path.relative(findDocRoot(), target).replace(/\\/g, '/');

                // The classroom checklist runs under the shared internal password, so
                // there is no individual staff identity to record here.
                const uploader = 'staff';
                /* Most uploads are one per child/year/field/kind. Parent Interview is
                   explicitly once per child: a replacement scan re-points the newest
                   semantic row while the superseded physical file remains on disk. */
                const where = kind === 'interviewform'
                    ? `StudentId=${studentId} AND FormField=${esc(field)} AND Kind=${esc(kind)}`
                    : `StudentId=${studentId} AND SchoolYear=${esc(year)} AND FormField=${esc(field)} AND Kind=${esc(kind)}`;
                const updateWhere = kind === 'interviewform'
                    ? `Id=(SELECT TOP 1 Id FROM ChildFiles WHERE ${where} ORDER BY UploadedAt DESC,Id DESC)`
                    : where;
                let sql = childFileEnsureSQL()
                    + `IF EXISTS (SELECT 1 FROM ChildFiles WHERE ${where})
    UPDATE ChildFiles SET FileName=${esc(fileName)},RelPath=${esc(rel)},UploadedBy=${esc(uploader)},UploadedAt=GETDATE() WHERE ${updateWhere}
ELSE
    INSERT INTO ChildFiles (StudentId,SchoolYear,FormField,Kind,FileName,RelPath,UploadedBy,UploadedAt)
    VALUES (${studentId},${esc(year)},${esc(field)},${esc(kind)},${esc(fileName)},${esc(rel)},${esc(uploader)},GETDATE());
`;
                // Report cards and explicitly identified initial assessments are the
                // whole evidence item represented by their pill, so filing one ticks it.
                if (kind === 'report' || kind === 'initialasq' || kind === 'initialase') {
                    sql += trackingTickSQL(studentId, year, field);
                }
                /* A scanned Parent Interview is the complete, authoritative interview.
                   Tick the checklist directly; /api/child-forms now reads this ChildFiles
                   row, so no sparse electronic-form placeholder is created. */
                if (kind === 'interviewform') {
                    sql += trackingTickSQL(studentId, year, field);
                }
                // Proof of income also lives on the enrollment record; a scan here is the
                // real evidence, so mark the flag and remember the file so the roster's
                // ProofOfIncome column and the dashboard counts agree with this grid.
                if (isChildDoc && kind === 'incomeproof') {
                    sql += `\nUPDATE rptMasterEnrollment SET ProofOfIncomeUploaded=1,ProofOfIncomeFile=${esc(fileName)} WHERE Id=${studentId};`;
                }
                const w = runSQL(sql);
                if (!w.ok) {
                    return sendJSON(res, 500, {
                        error: 'The file was saved as "' + fileName + '" but could not be recorded: ' + w.error
                    });
                }
                console.log('[CHILD FILE] ' + childName + ' ' + field + '/' + kind + ' -> ' + rel);
                return sendJSON(res, 200, { success: true, name: fileName, relPath: rel, kind: kind, field: field });
            }
            return sendJSON(res, 400, { error: 'No file found in that upload.' });
        });
        return;
    }

    /* Uploaded child-file metadata. School-year evidence is limited to the selected
       year. A Parent Interview scan and a child's explicitly identified initial ASQ/ASE
       are lifetime evidence, so their newest dedicated records appear in every year. */
    if (req.method === 'GET' && url === '/api/child-files') {
        if (!checkClassroomAuth(req, res)) return;
        const year = resolveSchoolYear(new URLSearchParams(req.url.split('?')[1] || '').get('year'));
        /* A DERIVED TABLE, deliberately — not a CTE.

           runSQLRows embeds whatever it is given inside a scalar subquery
           (`ISNULL(( <innerSelect> FOR JSON PATH ), '')`). A CTE cannot live there,
           and a leading ';' inside '(' is a syntax error outright. This endpoint was
           written as `;WITH CandidateFiles AS (...)` on 2026-10-14, which made every
           request fail to compile. sqlcmd reports that on stdout and still exits 0, so
           runSQL returned ok, no chunk rows were produced, and the empty-payload branch
           turned it into a perfectly healthy-looking `files: []` with HTTP 200.

           The effect: every uploaded parent questionnaire and report card in the
           program read as "not uploaded". PI screenings dropped to amber because their
           completion needs the questionnaire; non-PI children were unaffected because
           theirs does not. Nothing was ever deleted — the read was broken for eleven
           days while the documents sat on disk.

           A derived table is valid in this position and produces identical rows. */
        const r = runSQLRows(
            `SELECT StudentId,FormField,Kind,FileName,RelPath,
                    CONVERT(NVARCHAR(20),UploadedAt,120) AS UploadedAt
             FROM (
                SELECT StudentId,FormField,Kind,FileName,RelPath,UploadedAt,
                       ROW_NUMBER() OVER (
                           PARTITION BY StudentId,FormField,Kind
                           ORDER BY UploadedAt DESC,Id DESC
                       ) AS rn
                FROM ChildFiles
                WHERE SchoolYear=${esc(year)}
                   OR (FormField='ParentInterview' AND Kind='interviewform')
                   OR (FormField='FamilyCenteredAssessment' AND Kind='initialasq')
                   OR (FormField='FamilyGoalPlan' AND Kind='initialase')
             ) AS CandidateFiles
             WHERE rn=1`,
            childFileEnsureSQL());
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        return sendJSON(res, 200, { year: year, files: r.rows });
    }

    /* ── Per-child document checklist (compliance Item 2) ─────────────────
       The "on file" checkbox state for each required child-file document. A scan
       attached through /api/child-file-upload (field=ChildDoc) is the stronger
       evidence; this table records the case where the document is confirmed present
       in the child's folder without a scan yet (e.g. a paper copy). One row per
       (student, year, docKey). */
    if (req.method === 'GET' && url === '/api/child-doc-checklist') {
        if (!checkClassroomAuth(req, res)) return;
        const year = resolveSchoolYear(new URLSearchParams(req.url.split('?')[1] || '').get('year'));
        const r = runSQLRows(
            `SELECT StudentId, DocKey, OnFile FROM ChildDocChecklist WHERE SchoolYear=${esc(year)}`,
            childDocChecklistEnsureSQL());
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        return sendJSON(res, 200, { year: year, docs: r.rows });
    }

    if (req.method === 'POST' && url === '/api/child-doc-checklist') {
        if (!checkClassroomAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const studentId = parseInt(d.studentId, 10);
            const docKey = String(d.docKey || '').trim().toLowerCase();
            if (!studentId) return sendJSON(res, 400, { error: 'Which child?' });
            if (!CHILD_DOC_KEYS[docKey]) return sendJSON(res, 400, { error: 'Unknown document: ' + docKey });
            const year = resolveSchoolYear(d.year);
            const onFile = (d.onFile === true || d.onFile === 1 || d.onFile === '1') ? 1 : 0;
            const where = `StudentId=${studentId} AND SchoolYear=${esc(year)} AND DocKey=${esc(docKey)}`;
            let sql = childDocChecklistEnsureSQL()
                + `IF EXISTS (SELECT 1 FROM ChildDocChecklist WHERE ${where})
    UPDATE ChildDocChecklist SET OnFile=${onFile},UpdatedAt=GETDATE() WHERE ${where}
ELSE
    INSERT INTO ChildDocChecklist (StudentId,SchoolYear,DocKey,OnFile) VALUES (${studentId},${esc(year)},${esc(docKey)},${onFile});`;
            /* Proof of income has a second home on the enrollment record
               (ProofOfIncomeUploaded), read by the roster's ProofOfIncome column and the
               dashboard counts. Keep the two in step so the grid and the roster can never
               disagree: checking the income row here sets that flag too. */
            if (docKey === 'incomeproof') {
                sql += `\nUPDATE rptMasterEnrollment SET ProofOfIncomeUploaded=${onFile} WHERE Id=${studentId};`;
            }
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
    }

    /* Carry a returning child's document-checklist forward: copy the newest EARLIER
       year's "on file" flags into the year in view, as a starting point staff confirm.
       Only fills rows the current year does not already have, so it never overwrites
       work already done this year. Scans are NOT copied — a scan is that year's
       evidence. POST { year, program } (program limits it to that roster's children). */
    if (req.method === 'POST' && url === '/api/child-doc-checklist/carry-forward') {
        if (!checkClassroomAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const year = resolveSchoolYear(d.year);
            const program = d.program === 'PFA' ? 'PFA' : 'PI';
            /* For each active child in the program, find their latest prior-year rows and
               insert any the current year is missing. Done in SQL so it is one round trip.
               The prior year is picked per child (MAX(SchoolYear) < current). */
            const sql = childDocChecklistEnsureSQL()
                + `;WITH latest AS (
    SELECT c.StudentId, c.DocKey, c.OnFile,
           ROW_NUMBER() OVER (PARTITION BY c.StudentId, c.DocKey ORDER BY c.SchoolYear DESC) rn
    FROM ChildDocChecklist c
    JOIN rptMasterEnrollment e ON e.Id = c.StudentId
    WHERE c.SchoolYear < ${esc(year)} AND (e.Active='Yes' OR e.Active='YES')
      AND ISNULL(e.PFA_PI_na,'') = ${esc(program)}
)
INSERT INTO ChildDocChecklist (StudentId, SchoolYear, DocKey, OnFile)
SELECT l.StudentId, ${esc(year)}, l.DocKey, l.OnFile
FROM latest l
WHERE l.rn = 1 AND l.OnFile = 1
  AND NOT EXISTS (SELECT 1 FROM ChildDocChecklist cur
                  WHERE cur.StudentId = l.StudentId AND cur.SchoolYear = ${esc(year)} AND cur.DocKey = l.DocKey);
SELECT @@ROWCOUNT AS Copied;`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            const m = (r.data || '').match(/(\d+)/);
            sendJSON(res, 200, { success: true, copied: m ? parseInt(m[1], 10) : 0 });
        });
    }

    // GET parent interview for a student (internal - protected)
    if (req.method === 'GET' && url.startsWith('/api/parent-interview/')) {
        if (!checkClassroomAuth(req, res)) return;
        const studentId = parseInt(url.split('/')[3]);
        const iqs = new URLSearchParams(req.url.split('?')[1] || '');
        /* Parent Interview is once per child. ?priorTo remains for compatibility, but
           the normal read returns the newest populated electronic record across years.
           Sparse legacy rows created by old scan uploads sort behind real typed content. */
        const priorTo = iqs.get('priorTo') ? resolveSchoolYear(iqs.get('priorTo')) : null;
        const populatedOrder = `CASE WHEN NULLIF(FormData,'') IS NOT NULL
                OR NULLIF(ParentGoals,'') IS NOT NULL OR NULLIF(ParentConcerns,'') IS NOT NULL
                OR NULLIF(ChildStrengths,'') IS NOT NULL OR NULLIF(ParentSignature,'') IS NOT NULL
            THEN 0 ELSE 1 END,ISNULL(UpdatedAt,CreatedAt) DESC,Id DESC`;
        const whereYear = priorTo
            ? `SchoolYear < ${esc(priorTo)} ORDER BY SchoolYear DESC,${populatedOrder}`
            : `1=1 ORDER BY ${populatedOrder}`;
        const sql = parentInterviewEnsureSQL()
            + `SELECT TOP 1 Id,StudentId,InterviewDate,${txCol('ParentGoals')},${txCol('ParentConcerns')},${txCol('ChildStrengths')},${txCol('ParentSignature')},${txCol('StaffSignature')},${txCol('Notes')},${txCol('PreferredLanguage')},${txCol('TranslatorNeeded')},${txCol('TranslatorArrangements')},${txCol('FormData')} FROM ParentInterviews WHERE StudentId=${studentId} AND ${whereYear}`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = r.data.trim().split('\n')
            .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()))
            .map(l => {
                const v = l.split('|').map(x => x.trim());
                return { Id:v[0], StudentId:v[1], InterviewDate:v[2], ParentGoals:txDecode(v[3]), ParentConcerns:txDecode(v[4]), ChildStrengths:txDecode(v[5]), ParentSignature:txDecode(v[6]), StaffSignature:txDecode(v[7]), Notes:txDecode(v[8]), PreferredLanguage:txDecode(v[9]), TranslatorNeeded:txDecode(v[10]), TranslatorArrangements:txDecode(v[11]), FormData:txDecode(v[12]) };
            });
        return sendJSON(res, 200, rows.length ? rows[0] : null);
    }

    /* One-time catch-up (IT admin). PI children with a saved Parent Interview but no PDF the
       monitoring zip can find: no scan, no filed copy, no signature row. Default is a DRY
       RUN that only lists them; add ?apply=1 to build and file their PDFs. Safe to repeat:
       a child who now has a PDF no longer matches. Never touches a child with a scan. */
    if (req.method === 'POST' && url === '/api/admin/interview-pdf-backfill') {
        if (!checkITAdmin(req, res)) return;
        const apply = /(^|[?&])apply=1(&|$)/.test(req.url.split('?')[1] || '');
        const list = runSQLRows(
            `SELECT DISTINCT pi.StudentId, ISNULL(e.Last_Name,'') AS Last_Name, ISNULL(e.First_Name,'') AS First_Name
             FROM ParentInterviews pi JOIN rptMasterEnrollment e ON e.Id=pi.StudentId
             WHERE e.PFA_PI_na='PI'
               AND NOT EXISTS (SELECT 1 FROM ChildFiles f WHERE f.StudentId=pi.StudentId AND f.FormField='ParentInterview' AND f.Kind IN ('interviewform','interviewpdf'))
               AND NOT EXISTS (SELECT 1 FROM ChildSignatures s WHERE s.StudentId=pi.StudentId AND s.FormField='ParentInterview')`,
            parentInterviewEnsureSQL() + childFileEnsureSQL() + childSignatureEnsureSQL());
        if (!list.ok) return sendJSON(res, 500, { error: 'Could not list the interviews: ' + list.error });
        const out = { apply: apply, candidates: list.rows.length, filed: [], failed: [], children: list.rows.map(r => r.Last_Name + ', ' + r.First_Name) };
        if (!apply) return sendJSON(res, 200, out);
        list.rows.forEach(r => {
            const name = r.Last_Name + ', ' + r.First_Name;
            try {
                // One child per query: the FormData blob can carry a signature image.
                const q = runSQLRows(
                    `SELECT TOP 1 ISNULL(pi.SchoolYear,'') AS SchoolYear, ISNULL(pi.InterviewDate,'') AS InterviewDate,
                            ISNULL(pi.PreferredLanguage,'') AS PreferredLanguage, ISNULL(pi.TranslatorNeeded,'') AS TranslatorNeeded,
                            ISNULL(CAST(pi.TranslatorArrangements AS NVARCHAR(MAX)),'') AS TranslatorArrangements,
                            ISNULL(CAST(pi.FormData AS NVARCHAR(MAX)),'') AS FormData,
                            ISNULL(CAST(pi.ParentGoals AS NVARCHAR(MAX)),'') AS ParentGoals,
                            ISNULL(CAST(pi.ParentConcerns AS NVARCHAR(MAX)),'') AS ParentConcerns,
                            ISNULL(CAST(pi.ChildStrengths AS NVARCHAR(MAX)),'') AS ChildStrengths,
                            ISNULL(CAST(pi.Notes AS NVARCHAR(MAX)),'') AS Notes
                     FROM ParentInterviews pi WHERE pi.StudentId=${parseInt(r.StudentId, 10)} ORDER BY ${PI_INTERVIEW_ORDER}`);
                if (!q.ok || !q.rows.length) throw new Error(q.error || 'no interview row');
                const row = q.rows[0];
                let fd = {};
                try { fd = row.FormData ? JSON.parse(row.FormData) : {}; } catch (e) { fd = {}; }
                // Older rows kept the four summary answers only in their own columns.
                if (!fd.parentGoals && row.ParentGoals) fd.parentGoals = row.ParentGoals;
                if (!fd.parentConcerns && row.ParentConcerns) fd.parentConcerns = row.ParentConcerns;
                if (!fd.childStrengths && row.ChildStrengths) fd.childStrengths = row.ChildStrengths;
                if (!fd.additionalNotes && row.Notes) fd.additionalNotes = row.Notes;
                const done = fileInterviewPdfFromData(r.StudentId, resolveSchoolYear(row.SchoolYear), fd, {
                    interviewDate: row.InterviewDate, preferredLanguage: row.PreferredLanguage,
                    translatorNeeded: row.TranslatorNeeded, translatorArrangements: row.TranslatorArrangements,
                    capturedOn: 'backfill' });
                if (done.status === 200) out.filed.push(name);
                else out.failed.push(name + ': ' + ((done.body && done.body.error) || done.status));
            } catch (e) { out.failed.push(name + ': ' + e.message); }
        });
        return sendJSON(res, 200, out);
    }

    // POST save parent interview (internal - protected)
    if (req.method === 'POST' && url.startsWith('/api/parent-interview/')) {
        if (!checkClassroomAuth(req, res)) return;
        const studentId = parseInt(url.split('/')[3]);
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const year = resolveSchoolYear(d.year);
            const scan = latestParentInterviewScan(studentId);
            if (!scan.ok) return sendJSON(res, 500, { error: scan.error });
            if (scan.row) {
                return sendJSON(res, 409, {
                    error: 'A signed/scanned Parent Interview is already on file. Open that document instead of creating a second interview.'
                });
            }
            // The whole form arrives as an object; store it as a JSON string. esc()
            // adds the SQL quoting, so JSON.stringify must stay raw here or the stored
            // JSON ends up double-escaped and unparseable (same rule as parent-portal/sign).
            const formDataJson = d.formData ? JSON.stringify(d.formData) : '';
            const sql = parentInterviewEnsureSQL()
                + isbeTrackingEnsureSQL()
                + `IF EXISTS (SELECT 1 FROM ParentInterviews WHERE StudentId=${studentId})
                    UPDATE ParentInterviews SET InterviewDate=${esc(d.interviewDate)},ParentGoals=${esc(d.parentGoals)},ParentConcerns=${esc(d.parentConcerns)},ChildStrengths=${esc(d.childStrengths)},ParentSignature=${esc(d.parentSignature)},StaffSignature=${esc(d.staffSignature)},Notes=${esc(d.notes)},PreferredLanguage=${esc(d.preferredLanguage)},TranslatorNeeded=${esc(d.translatorNeeded)},TranslatorArrangements=${esc(d.translatorArrangements)},FormData=${esc(formDataJson)},UpdatedAt=GETDATE() WHERE Id=(SELECT TOP 1 Id FROM ParentInterviews WHERE StudentId=${studentId} ORDER BY ISNULL(UpdatedAt,CreatedAt) DESC,Id DESC)
                ELSE
                    INSERT INTO ParentInterviews (StudentId,SchoolYear,InterviewDate,ParentGoals,ParentConcerns,ChildStrengths,ParentSignature,StaffSignature,Notes,PreferredLanguage,TranslatorNeeded,TranslatorArrangements,FormData) VALUES (${studentId},${esc(year)},${esc(d.interviewDate)},${esc(d.parentGoals)},${esc(d.parentConcerns)},${esc(d.childStrengths)},${esc(d.parentSignature)},${esc(d.staffSignature)},${esc(d.notes)},${esc(d.preferredLanguage)},${esc(d.translatorNeeded)},${esc(d.translatorArrangements)},${esc(formDataJson)});
`
                + trackingTickSQL(studentId, year, 'ParentInterview');
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            const fam = fillFamilyFromForm(studentId, 'interview', actorLabel(req));
            sendJSON(res, 200, { success: true, family: fam });
        });
        return;
    }

    // GET permission slip for a student (internal - protected)
    if (req.method === 'GET' && url.startsWith('/api/permission-slip/')) {
        if (!checkClassroomAuth(req, res)) return;
        const studentId = parseInt(url.split('/')[3]);
        const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='PermissionSlips')
            CREATE TABLE PermissionSlips (
                Id INT IDENTITY(1,1) PRIMARY KEY,
                StudentId INT NOT NULL,
                ParentName NVARCHAR(200),
                SchoolYear NVARCHAR(20),
                SignedDate NVARCHAR(20),
                Teacher NVARCHAR(200),
                ParentSignature NVARCHAR(200),
                ParentSigDate NVARCHAR(20),
                TeacherSignature NVARCHAR(200),
                TeacherSigDate NVARCHAR(20),
                CreatedAt DATETIME DEFAULT GETDATE(),
                UpdatedAt DATETIME DEFAULT GETDATE()
            );
            ${schoolYearColumnSQL('PermissionSlips')}
            SELECT Id,StudentId,ISNULL(ParentName,'') AS ParentName,ISNULL(SchoolYear,'') AS SchoolYear,ISNULL(SignedDate,'') AS SignedDate,ISNULL(Teacher,'') AS Teacher,ISNULL(ParentSignature,'') AS ParentSignature,ISNULL(ParentSigDate,'') AS ParentSigDate,ISNULL(TeacherSignature,'') AS TeacherSignature,ISNULL(TeacherSigDate,'') AS TeacherSigDate,CreatedAt,UpdatedAt FROM PermissionSlips WHERE StudentId=${studentId} AND SchoolYear=${esc(resolveSchoolYear(new URLSearchParams(req.url.split('?')[1] || '').get('year')))}`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = r.data.trim().split('\n')
            .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()))
            .map(l => {
                const v = l.split('|').map(x => x.trim());
                return { Id:v[0], StudentId:v[1], ParentName:v[2], SchoolYear:v[3], SignedDate:v[4], Teacher:v[5], ParentSignature:v[6], ParentSigDate:v[7], TeacherSignature:v[8], TeacherSigDate:v[9], CreatedAt:v[10], UpdatedAt:v[11] };
            });
        return sendJSON(res, 200, rows.length ? rows[0] : null);
    }

    // POST save permission slip (internal - protected)
    if (req.method === 'POST' && url.startsWith('/api/permission-slip/')) {
        if (!checkClassroomAuth(req, res)) return;
        const studentId = parseInt(url.split('/')[3]);
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            // The slip form already carries the school year it was filled in for;
            // that is the year the record belongs to.
            const slipYear = resolveSchoolYear(d.schoolYear || d.year);
            const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='PermissionSlips')
                CREATE TABLE PermissionSlips (
                    Id INT IDENTITY(1,1) PRIMARY KEY,
                    StudentId INT NOT NULL,
                    ParentName NVARCHAR(200),
                    SchoolYear NVARCHAR(20),
                    SignedDate NVARCHAR(20),
                    Teacher NVARCHAR(200),
                    ParentSignature NVARCHAR(200),
                    ParentSigDate NVARCHAR(20),
                    TeacherSignature NVARCHAR(200),
                    TeacherSigDate NVARCHAR(20),
                    CreatedAt DATETIME DEFAULT GETDATE(),
                    UpdatedAt DATETIME DEFAULT GETDATE()
                );
                ${schoolYearColumnSQL('PermissionSlips')}
                IF EXISTS (SELECT 1 FROM PermissionSlips WHERE StudentId=${studentId} AND SchoolYear=${esc(slipYear)})
                    UPDATE PermissionSlips SET ParentName=${esc(d.parentName)},SignedDate=${esc(d.signedDate)},Teacher=${esc(d.teacher)},ParentSignature=${esc(d.parentSignature)},ParentSigDate=${esc(d.parentSigDate)},TeacherSignature=${esc(d.teacherSignature)},TeacherSigDate=${esc(d.teacherSigDate)},UpdatedAt=GETDATE() WHERE StudentId=${studentId} AND SchoolYear=${esc(slipYear)}
                ELSE
                    INSERT INTO PermissionSlips (StudentId,SchoolYear,ParentName,SignedDate,Teacher,ParentSignature,ParentSigDate,TeacherSignature,TeacherSigDate) VALUES (${studentId},${esc(slipYear)},${esc(d.parentName)},${esc(d.signedDate)},${esc(d.teacher)},${esc(d.parentSignature)},${esc(d.parentSigDate)},${esc(d.teacherSignature)},${esc(d.teacherSigDate)});
`
                + trackingTickSQL(studentId, slipYear, 'PermissionSlip');
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            const fam = fillFamilyFromForm(studentId, 'slip', actorLabel(req));
            sendJSON(res, 200, { success: true, family: fam });
        });
        return;
    }

    // GET a PICC document form for a student (internal - protected)
    // /api/pi-doc/<form-type>/<studentId>
    if (req.method === 'GET' && url.startsWith('/api/pi-doc/')) {
        if (!checkClassroomAuth(req, res)) return;
        const parts = url.split('/');
        const cfg = PI_DOC_FORMS[parts[3]];
        if (!cfg) return sendJSON(res, 404, { error: 'Unknown form type' });
        const studentId = parseInt(parts[4]);
        if (!studentId) return sendJSON(res, 400, { error: 'Invalid student id' });

        // `url` has the query string stripped, so read params off req.url.
        const year = resolveSchoolYear(new URLSearchParams(req.url.split('?')[1] || '').get('year'));
        const select = cfg.columns.map(([name]) => txCol(name)).join(',');
        const sql = docFormEnsureSQL(cfg)
            + `SELECT Id,StudentId,${select} FROM ${cfg.table} WHERE StudentId=${studentId} AND SchoolYear=${esc(year)}`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = r.data.trim().split('\n')
            .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()));
        if (!rows.length) return sendJSON(res, 200, { found: false });
        const v = rows[0].split('|').map(x => x.trim());
        const out = { found: true, Id: v[0], StudentId: v[1] };
        cfg.columns.forEach(([name], i) => { out[name] = txDecode(v[i + 2]); });
        return sendJSON(res, 200, out);
    }

    // POST save a PICC document form (internal - protected)
    // Upserts the form row and auto-checks the matching roster column.
    if (req.method === 'POST' && url.startsWith('/api/pi-doc/')) {
        if (!checkClassroomAuth(req, res)) return;
        const parts = url.split('/');
        const cfg = PI_DOC_FORMS[parts[3]];
        if (!cfg) return sendJSON(res, 404, { error: 'Unknown form type' });
        const studentId = parseInt(parts[4]);
        if (!studentId) return sendJSON(res, 400, { error: 'Invalid student id' });

        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const year = resolveSchoolYear(d.year);
            const names = cfg.columns.map(([name]) => name).join(',');
            const vals = cfg.columns.map(([, , key]) => esc(d[key])).join(',');
            const sets = cfg.columns.map(([name, , key]) => `${name}=${esc(d[key])}`).join(',');
            const sql = docFormEnsureSQL(cfg)
                + isbeTrackingEnsureSQL()
                + `IF EXISTS (SELECT 1 FROM ${cfg.table} WHERE StudentId=${studentId} AND SchoolYear=${esc(year)})
    UPDATE ${cfg.table} SET ${sets},UpdatedAt=GETDATE() WHERE StudentId=${studentId} AND SchoolYear=${esc(year)}
ELSE
    INSERT INTO ${cfg.table} (StudentId,SchoolYear,${names}) VALUES (${studentId},${esc(year)},${vals});
`
                + trackingTickSQL(studentId, year, cfg.trackingColumn);
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // GET screening score for a student (internal - protected)
    if (req.method === 'GET' && url.startsWith('/api/screening/')) {
        if (!checkClassroomAuth(req, res)) return;
        const studentId = parseInt(url.split('/')[3]);
        const query = req.url.split('?')[1] || '';
        const params = new URLSearchParams(query);
        const type = params.get('type') || '';
        const period = params.get('period') || '';
        const scrYear = resolveSchoolYear(params.get('year'));
        const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ScreeningScores')
            CREATE TABLE ScreeningScores (
                Id INT IDENTITY(1,1) PRIMARY KEY,
                StudentId INT NOT NULL,
                ScreeningType NVARCHAR(20),
                Period NVARCHAR(20),
                ScreeningDate NVARCHAR(20),
                CompletedBy NVARCHAR(20),
                Interval NVARCHAR(30),
                ReferralMade NVARCHAR(10),
                CommScore NVARCHAR(10),CommStatus NVARCHAR(20),
                GrossScore NVARCHAR(10),GrossStatus NVARCHAR(20),
                FineScore NVARCHAR(10),FineStatus NVARCHAR(20),
                ProblemScore NVARCHAR(10),ProblemStatus NVARCHAR(20),
                PersonalScore NVARCHAR(10),PersonalStatus NVARCHAR(20),
                SETotal NVARCHAR(10),SECutoff NVARCHAR(10),SEResult NVARCHAR(20),
                Notes NVARCHAR(MAX),
                CreatedAt DATETIME DEFAULT GETDATE(),
                UpdatedAt DATETIME DEFAULT GETDATE()
            );
            ${schoolYearColumnSQL('ScreeningScores')}
            SELECT Id,StudentId,ScreeningType,Period,ISNULL(ScreeningDate,'') AS ScreeningDate,ISNULL(CompletedBy,'') AS CompletedBy,ISNULL([Interval],'') AS [Interval],ISNULL(ReferralMade,'') AS ReferralMade,ISNULL(CommScore,'') AS CommScore,ISNULL(CommStatus,'') AS CommStatus,ISNULL(GrossScore,'') AS GrossScore,ISNULL(GrossStatus,'') AS GrossStatus,ISNULL(FineScore,'') AS FineScore,ISNULL(FineStatus,'') AS FineStatus,ISNULL(ProblemScore,'') AS ProblemScore,ISNULL(ProblemStatus,'') AS ProblemStatus,ISNULL(PersonalScore,'') AS PersonalScore,ISNULL(PersonalStatus,'') AS PersonalStatus,ISNULL(SETotal,'') AS SETotal,ISNULL(SECutoff,'') AS SECutoff,ISNULL(SEResult,'') AS SEResult,ISNULL(Notes,'') AS Notes FROM ScreeningScores WHERE StudentId=${studentId} AND ScreeningType=${esc(type)} AND Period=${esc(period)} AND SchoolYear=${esc(scrYear)}`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = r.data.trim().split('\n')
            .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()))
            .map(l => {
                const v = l.split('|').map(x => x.trim());
                return { Id:v[0],StudentId:v[1],ScreeningType:v[2],Period:v[3],ScreeningDate:v[4],CompletedBy:v[5],Interval:v[6],ReferralMade:v[7],CommScore:v[8],CommStatus:v[9],GrossScore:v[10],GrossStatus:v[11],FineScore:v[12],FineStatus:v[13],ProblemScore:v[14],ProblemStatus:v[15],PersonalScore:v[16],PersonalStatus:v[17],SETotal:v[18],SECutoff:v[19],SEResult:v[20],Notes:v[21] };
            });
        return sendJSON(res, 200, rows.length ? rows[0] : null);
    }

    // POST save screening score (internal - protected)
    if (req.method === 'POST' && url.startsWith('/api/screening/')) {
        if (!checkClassroomAuth(req, res)) return;
        const studentId = parseInt(url.split('/')[3]);
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            // Map period to ISBE tracking field
            let isbeField = '';
            if (d.type === 'ASQ-3' && d.period === 'Beginning') isbeField = 'BegASQ';
            else if (d.type === 'ASQ-3' && d.period === 'End') isbeField = 'EndASQ';
            else if (d.type === 'ASQ:SE-2' && d.period === 'Beginning') isbeField = 'BegASE';
            else if (d.type === 'ASQ:SE-2' && d.period === 'End') isbeField = 'EndASE';
            const scrYear = resolveSchoolYear(d.year);

            const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ScreeningScores')
                CREATE TABLE ScreeningScores (
                    Id INT IDENTITY(1,1) PRIMARY KEY,
                    StudentId INT NOT NULL,
                    ScreeningType NVARCHAR(20),
                    Period NVARCHAR(20),
                    ScreeningDate NVARCHAR(20),
                    CompletedBy NVARCHAR(20),
                    [Interval] NVARCHAR(30),
                    ReferralMade NVARCHAR(10),
                    CommScore NVARCHAR(10),CommStatus NVARCHAR(20),
                    GrossScore NVARCHAR(10),GrossStatus NVARCHAR(20),
                    FineScore NVARCHAR(10),FineStatus NVARCHAR(20),
                    ProblemScore NVARCHAR(10),ProblemStatus NVARCHAR(20),
                    PersonalScore NVARCHAR(10),PersonalStatus NVARCHAR(20),
                    SETotal NVARCHAR(10),SECutoff NVARCHAR(10),SEResult NVARCHAR(20),
                    Notes NVARCHAR(MAX),
                    CreatedAt DATETIME DEFAULT GETDATE(),
                    UpdatedAt DATETIME DEFAULT GETDATE()
                );
                ${schoolYearColumnSQL('ScreeningScores')}
                IF EXISTS (SELECT 1 FROM ScreeningScores WHERE StudentId=${studentId} AND ScreeningType=${esc(d.type)} AND Period=${esc(d.period)} AND SchoolYear=${esc(scrYear)})
                    UPDATE ScreeningScores SET ScreeningDate=${esc(d.screeningDate)},CompletedBy=${esc(d.completedBy)},[Interval]=${esc(d.interval)},ReferralMade=${esc(d.referralMade)},CommScore=${esc(d.commScore||'')},CommStatus=${esc(d.commStatus||'')},GrossScore=${esc(d.grossScore||'')},GrossStatus=${esc(d.grossStatus||'')},FineScore=${esc(d.fineScore||'')},FineStatus=${esc(d.fineStatus||'')},ProblemScore=${esc(d.problemScore||'')},ProblemStatus=${esc(d.problemStatus||'')},PersonalScore=${esc(d.personalScore||'')},PersonalStatus=${esc(d.personalStatus||'')},SETotal=${esc(d.seTotal||'')},SECutoff=${esc(d.seCutoff||'')},SEResult=${esc(d.seResult||'')},Notes=${esc(d.notes)},UpdatedAt=GETDATE() WHERE StudentId=${studentId} AND ScreeningType=${esc(d.type)} AND Period=${esc(d.period)} AND SchoolYear=${esc(scrYear)}
                ELSE
                    INSERT INTO ScreeningScores (StudentId,SchoolYear,ScreeningType,Period,ScreeningDate,CompletedBy,[Interval],ReferralMade,CommScore,CommStatus,GrossScore,GrossStatus,FineScore,FineStatus,ProblemScore,ProblemStatus,PersonalScore,PersonalStatus,SETotal,SECutoff,SEResult,Notes) VALUES (${studentId},${esc(scrYear)},${esc(d.type)},${esc(d.period)},${esc(d.screeningDate)},${esc(d.completedBy)},${esc(d.interval)},${esc(d.referralMade)},${esc(d.commScore||'')},${esc(d.commStatus||'')},${esc(d.grossScore||'')},${esc(d.grossStatus||'')},${esc(d.fineScore||'')},${esc(d.fineStatus||'')},${esc(d.problemScore||'')},${esc(d.problemStatus||'')},${esc(d.personalScore||'')},${esc(d.personalStatus||'')},${esc(d.seTotal||'')},${esc(d.seCutoff||'')},${esc(d.seResult||'')},${esc(d.notes)});
`
                + (isbeField ? trackingTickSQL(studentId, scrYear, isbeField) : '');
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // ══════════════════════════════════════════
    // PARENT PORTAL (public - code-authenticated)
    // ══════════════════════════════════════════

    // POST parent portal login (public)
    if (req.method === 'POST' && url === '/api/parent-portal/login') {
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const code = (d.code || '').trim().toUpperCase();
            if (!code) return sendJSON(res, 400, { error: 'Code required' });

            // Ensure the enrollment language field exists before selecting it in the
            // separate lookup batch below (newer databases already have it).
            runSQL(`IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='HomeLanguage') ALTER TABLE rptMasterEnrollment ADD HomeLanguage NVARCHAR(60);
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='HomeLanguage') ALTER TABLE PreEnrollment ADD HomeLanguage NVARCHAR(60)`);

            // Ensure table exists and look up code
            const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ParentCodes')
                CREATE TABLE ParentCodes (
                    Id INT IDENTITY(1,1) PRIMARY KEY,
                    StudentId INT NOT NULL,
                    Code NVARCHAR(10) NOT NULL UNIQUE,
                    CreatedAt DATETIME DEFAULT GETDATE()
                );
                SELECT pc.StudentId,e.First_Name,e.Last_Name,e.Birth_date,e.RoomNumber,r.Room,
                    ISNULL(e.HouseholdIncome,'') AS HouseholdIncome,ISNULL(CAST(e.HouseholdSize AS NVARCHAR),'') AS HouseholdSize,
                    ISNULL(e.PublicBenefits,'') AS PublicBenefits,ISNULL(e.IEP,'') AS IEP,ISNULL(e.Military,'') AS Military,
                    ISNULL(e.Category,'') AS Category,ISNULL(e.City_Town,'') AS City_Town,ISNULL(e.PFA_PI_na,'') AS PFA_PI_na,
                    ISNULL(e.HomeLanguage,'') AS HomeLanguage
                FROM ParentCodes pc
                JOIN rptMasterEnrollment e ON pc.StudentId=e.Id
                LEFT JOIN dimClassrooms r ON e.RoomNumber=r.RoomNumber
                WHERE pc.Code=${esc(code)}`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            const lines = r.data.trim().split('\n')
                .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()));
            if (!lines.length) return sendJSON(res, 200, { success: false, error: 'Invalid code' });
            const v = lines[0].split('|').map(x => x.trim());
            const student = { Id:v[0], First_Name:v[1], Last_Name:v[2], Birth_date:v[3], RoomNumber:v[4], Room:v[5], HouseholdIncome:v[6], HouseholdSize:v[7], PublicBenefits:v[8], IEP:v[9], Military:v[10], Category:v[11], City_Town:v[12], PFA_PI_na:v[13], HomeLanguage:v[14] };
            /* The teacher's name comes from the staff room links, like everywhere else.
               It used to be selected from dimClassrooms.TeacherDescription, which is
               exactly how a departed teacher's name reached the permission slip a parent
               signs. A read failure leaves it blank rather than guessing, and the slip
               prints its underscore line, which is at least honest. */
            const parentCaptions = roomTeacherCaptions();
            const parentRoom = parentCaptions.byRoom[parseInt(student.RoomNumber, 10) || 0];
            student.TeacherDescription = parentRoom ? parentRoom.caption : '';

            // Get tracking status for the year in progress. A parent following a
            // code should see whether THIS year's slip and interview are done, not
            // whether last year's were.
            const tSql = isbeTrackingEnsureSQL()
                + `SELECT PermissionSlip,ParentInterview FROM ISBETracking WHERE StudentId=${parseInt(student.Id)} AND SchoolYear=${esc(currentSchoolYear())}`;
            const tRes = runSQL(tSql);
            let tracking = {};
            if (tRes.ok) {
                const tLines = tRes.data.trim().split('\n')
                    .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()));
                if (tLines.length) {
                    const tv = tLines[0].split('|').map(x => x.trim());
                    tracking = { PermissionSlip: tv[0]==='1', ParentInterview: tv[1]==='1' };
                }
            }

            // Get pre-enrollment data if available
            /* Full pre-enrollment record for the rich Parent Interview prefill, matched
               the SAME reliable way /api/student-intake does — the stored PreEnrollmentId
               link first, then an exact child name + DOB match for children enrolled
               before the link existed. The old LIKE-on-first-name match could pull the
               wrong family; a code maps to one child, so the match must too. Returns the
               field names the shared prefill reads (ParentFirst/Last, contact, income,
               household, and the risk factors the family themselves reported at intake). */
            let preEnroll = {};
            const flat = col => `REPLACE(REPLACE(ISNULL(${col},''),CHAR(13),' '),CHAR(10),' ')`;
            const peCols = `ISNULL(p.FirstName,'') AS ParentFirst,ISNULL(p.LastName,'') AS ParentLast,`
                + `ISNULL(p.Phone,'') AS Phone,ISNULL(p.Email,'') AS Email,ISNULL(p.Address,'') AS Address,`
                + `ISNULL(p.City,'') AS City,ISNULL(p.Zip,'') AS Zip,`
                + `ISNULL(p.HouseholdIncome,'') AS HouseholdIncome,ISNULL(CAST(p.HouseholdSize AS NVARCHAR),'') AS HouseholdSize,`
                + `ISNULL(p.PublicBenefits,'') AS PublicBenefits,ISNULL(p.HomeLanguage,'') AS HomeLanguage,`
                + `ISNULL(p.Homeless,'') AS Homeless,ISNULL(p.FosterAdopted,'') AS FosterAdopted,ISNULL(p.IEP,'') AS IEP,`
                + `ISNULL(p.EarlyIntervention,'') AS EarlyIntervention,ISNULL(p.AbuseHistory,'') AS AbuseHistory,`
                + `ISNULL(p.MentalIllness,'') AS MentalIllness,ISNULL(p.DcfsInvolvement,'') AS DcfsInvolvement,`
                + `ISNULL(p.SubstanceAbuse,'') AS SubstanceAbuse,ISNULL(p.FamilyDeath,'') AS FamilyDeath,`
                + `ISNULL(p.ParentIncarcerated,'') AS ParentIncarcerated,ISNULL(p.TeenParent,'') AS TeenParent,`
                + `ISNULL(p.BornOutsideUS,'') AS BornOutsideUS,ISNULL(p.NonEnglishHome,'') AS NonEnglishHome,`
                + `ISNULL(p.ActiveMilitary,'') AS ActiveMilitary,${flat('p.LivingSituation')} AS LivingSituation,`
                + `${flat('p.Notes')} AS Notes,ISNULL(p.ChildName,'') AS ChildName,ISNULL(p.ChildBirthDate,'') AS ChildBirthDate`
                /* Appended, never inserted: the row is parsed positionally, so a new
                   column in the middle would shift every later value by one. These are
                   the pre-enrollment application answers the Weighted Eligibility form
                   and the waiting-list score are built from. SubmittedAt is a DATETIME,
                   so it is converted to a plain date rather than ISNULL'd to '' (which
                   would land as 1900-01-01). */
                + `,ISNULL(CONVERT(NVARCHAR(10),p.SubmittedAt,120),'') AS SubmittedAt,`
                + `ISNULL(p.AgeGroup,'') AS AgeGroup,ISNULL(p.DaysRequested,'') AS DaysRequested,`
                + `ISNULL(p.CaregiverOther,'') AS CaregiverOther,ISNULL(p.LowBirthWeight,'') AS LowBirthWeight,`
                + `ISNULL(p.NoHSDiploma,'') AS NoHSDiploma,ISNULL(p.PriorEarlyLearning,'') AS PriorEarlyLearning,`
                + `ISNULL(p.BrightpointSubsidy,'') AS BrightpointSubsidy,ISNULL(p.ScreeningDelayNoEi,'') AS ScreeningDelayNoEi,`
                + `ISNULL(p.ParentEll,'') AS ParentEll,ISNULL(p.IncomeBelow50Fpl,'') AS IncomeBelow50Fpl,`
                // Appended last (positional parse): Parent Interview answers + siblings.
                + preEnrollInterviewCols();
            const peKeys = ['ParentFirst','ParentLast','Phone','Email','Address','City','Zip','HouseholdIncome','HouseholdSize','PublicBenefits','HomeLanguage','Homeless','FosterAdopted','IEP','EarlyIntervention','AbuseHistory','MentalIllness','DcfsInvolvement','SubstanceAbuse','FamilyDeath','ParentIncarcerated','TeenParent','BornOutsideUS','NonEnglishHome','ActiveMilitary','LivingSituation','Notes','ChildName','ChildBirthDate',
                'SubmittedAt','AgeGroup','DaysRequested','CaregiverOther','LowBirthWeight','NoHSDiploma','PriorEarlyLearning','BrightpointSubsidy','ScreeningDelayNoEi','ParentEll','IncomeBelow50Fpl'].concat(PE_INTERVIEW_KEYS);
            // The interview columns may not exist yet if no application has been made
            // since this deploy; the SELECT below names them, so make sure first.
            runSQL(preEnrollInterviewEnsureSQL());
            const peSql = `SELECT TOP 1 ${peCols} FROM rptMasterEnrollment e INNER JOIN PreEnrollment p ON p.Id = e.PreEnrollmentId WHERE e.Id=${parseInt(student.Id)}
                UNION ALL
                SELECT TOP 1 ${peCols} FROM rptMasterEnrollment e INNER JOIN PreEnrollment p ON LTRIM(RTRIM(p.ChildName))=LTRIM(RTRIM(e.First_Name+' '+e.Last_Name)) AND CONVERT(date,p.ChildBirthDate)=CONVERT(date,e.Birth_date) WHERE e.Id=${parseInt(student.Id)} AND e.PreEnrollmentId IS NULL`;
            const peRes = runSQL(peSql);
            if (peRes.ok) {
                const peLine = peRes.data.trim().split('\n')
                    .find(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()));
                if (peLine) {
                    const pv = peLine.split('|').map(x => x.trim());
                    peKeys.forEach((k, i) => { preEnroll[k] = pv[i] || ''; });
                }
            }
            // The family record staff maintain, laid over the application (same keys).
            try { Object.assign(preEnroll, family.intakeFor(student.Id)); }
            catch (e) { console.error('[PARENT PORTAL] family record not read for ' + student.Id + ': ' + e.message); }

            /* Resolve the child's one Parent Interview. A signed scan wins over any
               electronic draft/record. The parent page uses this source to open the
               scan directly instead of presenting a second blank electronic form. */
            const scanResult = latestParentInterviewScan(student.Id);
            if (!scanResult.ok) return sendJSON(res, 500, { error: scanResult.error });
            let interview = { source: 'none' };
            if (scanResult.row) {
                interview = { source: 'scan', name: scanResult.row.FileName || 'Parent Interview' };
            } else {
                const saved = runSQLRows(
                    `SELECT TOP 1 Id,InterviewDate,FormData,ParentGoals,ParentConcerns,
                            ChildStrengths,Notes,PreferredLanguage,TranslatorNeeded,TranslatorArrangements
                     FROM ParentInterviews
                     WHERE StudentId=${parseInt(student.Id)}
                       AND (NULLIF(FormData,'') IS NOT NULL OR NULLIF(ParentGoals,'') IS NOT NULL
                            OR NULLIF(ParentConcerns,'') IS NOT NULL OR NULLIF(ChildStrengths,'') IS NOT NULL
                            OR NULLIF(ParentSignature,'') IS NOT NULL)
                     ORDER BY ISNULL(UpdatedAt,CreatedAt) DESC,Id DESC`,
                    parentInterviewEnsureSQL());
                if (!saved.ok) return sendJSON(res, 500, { error: saved.error });
                if (saved.rows.length) {
                    /* A saved interview is only SIGNED when a parent signature is on it
                       (typed/portal-signed into the row, or drawn on the pad). Same rule as
                       the staff pages' green pill. Without it every unsigned draft read
                       "Signed" here, so a parent would think there was nothing left to do. */
                    const sig = runSQLRows(
                        `SELECT (SELECT COUNT(*) FROM ParentInterviews WHERE StudentId=${parseInt(student.Id)}
                                   AND NULLIF(LTRIM(RTRIM(CAST(ISNULL(ParentSignature,'') AS NVARCHAR(MAX)))),'') IS NOT NULL)
                              + (SELECT COUNT(*) FROM ChildSignatures WHERE StudentId=${parseInt(student.Id)}
                                   AND FormField='ParentInterview' AND Role='parent') AS N`,
                        childSignatureEnsureSQL());
                    const signed = !!(sig.ok && sig.rows.length && parseInt(sig.rows[0].N, 10) > 0);
                    interview = { source: 'electronic', record: saved.rows[0], signed: signed };
                }
            }

            sendJSON(res, 200, { success: true, student, tracking, preEnroll, interview });
        });
        return;
    }

    /* Parent-scoped access to the one uploaded Parent Interview scan. The browser sends
       only its family code; the server resolves both child and file, so a parent can
       never request an arbitrary library path. */
    if (req.method === 'POST' && url === '/api/parent-portal/interview-file') {
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const code = String(d.code || '').trim().toUpperCase();
            if (!code) return sendJSON(res, 400, { error: 'Parent code required' });
            const owner = runSQLRows(
                `SELECT TOP 1 StudentId FROM ParentCodes WHERE Code=${esc(code)}`);
            if (!owner.ok) return sendJSON(res, 500, { error: owner.error });
            if (!owner.rows.length) return sendJSON(res, 403, { error: 'Invalid code' });
            const scan = latestParentInterviewScan(owner.rows[0].StudentId);
            if (!scan.ok) return sendJSON(res, 500, { error: scan.error });
            if (!scan.row) return sendJSON(res, 404, { error: 'No uploaded Parent Interview is on file.' });
            const full = resolveDocPath(scan.row.RelPath);
            if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
                return sendJSON(res, 404, { error: 'The Parent Interview file could not be found.' });
            }
            let buf;
            try { buf = fs.readFileSync(full); }
            catch (e) { return sendJSON(res, 500, { error: 'Could not read the Parent Interview file.' }); }
            const ext = path.extname(full).toLowerCase();
            const mime = MIME[ext] || 'application/octet-stream';
            const inline = ['.pdf', '.png', '.jpg', '.jpeg'].includes(ext);
            res.writeHead(200, {
                'Content-Type': mime,
                'Content-Length': buf.length,
                'Content-Disposition': (inline ? 'inline' : 'attachment')
                    + '; filename="' + path.basename(full).replace(/"/g, '') + '"',
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'no-store'
            });
            return res.end(buf);
        });
        return;
    }

    // POST parent portal sign form (public)
    if (req.method === 'POST' && url === '/api/parent-portal/sign') {
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const code = (d.code || '').trim().toUpperCase();
            const formType = d.formType;
            const data = d.data || {};
            // A parent signing today is signing for the year in progress. The
            // form may also carry the year it was rendered with.
            const formYear = resolveSchoolYear(data.schoolYear || d.year);

            // Verify code and get student ID
            const lookupSql = `SELECT StudentId FROM ParentCodes WHERE Code=${esc(code)}`;
            const lr = runSQL(lookupSql);
            if (!lr.ok) return sendJSON(res, 500, { error: lr.error });
            const lookupLines = lr.data.trim().split('\n')
                .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()));
            if (!lookupLines.length) return sendJSON(res, 403, { error: 'Invalid code' });
            const studentId = parseInt(lookupLines[0].trim());

            if (formType === 'PermissionSlip') {
                const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='PermissionSlips')
                    CREATE TABLE PermissionSlips (
                        Id INT IDENTITY(1,1) PRIMARY KEY,StudentId INT NOT NULL,
                        ParentName NVARCHAR(200),SchoolYear NVARCHAR(20),SignedDate NVARCHAR(20),
                        Teacher NVARCHAR(200),ParentSignature NVARCHAR(200),ParentSigDate NVARCHAR(20),
                        TeacherSignature NVARCHAR(200),TeacherSigDate NVARCHAR(20),
                        CreatedAt DATETIME DEFAULT GETDATE(),UpdatedAt DATETIME DEFAULT GETDATE()
                    );
                    /* The parent now signs with a stylus, so ParentSignature holds an image
                       data URL rather than a typed name. Widen it from the original 200-char
                       column, guarded so it runs once. */
                    IF EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PermissionSlips' AND COLUMN_NAME='ParentSignature' AND CHARACTER_MAXIMUM_LENGTH <> -1)
                        ALTER TABLE PermissionSlips ALTER COLUMN ParentSignature NVARCHAR(MAX);
                    ${schoolYearColumnSQL('PermissionSlips')}
                    IF EXISTS (SELECT 1 FROM PermissionSlips WHERE StudentId=${studentId} AND SchoolYear=${esc(formYear)})
                        UPDATE PermissionSlips SET ParentName=${esc(data.parentName)},SignedDate=${esc(data.signedDate)},Teacher=${esc(data.teacher)},ParentSignature=${esc(data.parentSignature)},ParentSigDate=${esc(data.parentSigDate)},UpdatedAt=GETDATE() WHERE StudentId=${studentId} AND SchoolYear=${esc(formYear)}
                    ELSE
                        INSERT INTO PermissionSlips (StudentId,SchoolYear,ParentName,SignedDate,Teacher,ParentSignature,ParentSigDate) VALUES (${studentId},${esc(formYear)},${esc(data.parentName)},${esc(data.signedDate)},${esc(data.teacher)},${esc(data.parentSignature)},${esc(data.parentSigDate)});
`
                    + trackingTickSQL(studentId, formYear, 'PermissionSlip');
                const r = runSQL(sql);
                if (!r.ok) return sendJSON(res, 500, { error: r.error });
                fillFamilyFromForm(studentId, 'slip', 'parent portal');
                return sendJSON(res, 200, { success: true });
            }

            if (formType === 'ParentInterview') {
                const scan = latestParentInterviewScan(studentId);
                if (!scan.ok) return sendJSON(res, 500, { error: scan.error });
                if (scan.row) {
                    return sendJSON(res, 409, {
                        error: 'A signed Parent Interview is already on file. Open that document instead.'
                    });
                }
                // Full interview payload kept as JSON alongside the mapped columns.
                // esc() handles the quote escaping, so this must stay raw or the
                // stored JSON ends up double-escaped and unparseable.
                const jsonData = JSON.stringify(data);
                /* The parent portal now posts the SAME rich schema the admin form uses,
                   so `data` is keyed by schema id. Map the summary/PICC columns the
                   ISBE roster reads from those ids (parentGoals, parentConcerns,
                   childStrengths, additionalNotes), and derive the PI5.L/PI5.M language
                   fields from the Parent 1 language/translator answers. */
                const summary = {
                    goals: data.parentGoals || '',
                    concerns: data.parentConcerns || '',
                    strengths: data.childStrengths || '',
                    notes: data.additionalNotes || '',
                    prefLang: data.parent1Language || '',
                    translatorNeeded: data.parent1Translator || '',
                    translatorArrangements: data.translatorArrangements || ''
                };
                if (!summary.prefLang.trim() || !summary.translatorNeeded.trim()
                        || !summary.translatorArrangements.trim()) {
                    return sendJSON(res, 400, {
                        error: 'Language, translator-needed, and translator-arrangements answers are required.'
                    });
                }
                const sql = parentInterviewEnsureSQL()
                    + `IF EXISTS (SELECT 1 FROM ParentInterviews WHERE StudentId=${studentId})
                        UPDATE ParentInterviews SET InterviewDate=${esc(data.signDate||'')},ParentGoals=${esc(summary.goals)},ParentConcerns=${esc(summary.concerns)},ChildStrengths=${esc(summary.strengths)},Notes=${esc(summary.notes)},PreferredLanguage=${esc(summary.prefLang)},TranslatorNeeded=${esc(summary.translatorNeeded)},TranslatorArrangements=${esc(summary.translatorArrangements)},ParentSignature=${esc(data.parentSignature||'')},FormData=${esc(jsonData)},UpdatedAt=GETDATE() WHERE Id=(SELECT TOP 1 Id FROM ParentInterviews WHERE StudentId=${studentId} ORDER BY ISNULL(UpdatedAt,CreatedAt) DESC,Id DESC)
                    ELSE
                        INSERT INTO ParentInterviews (StudentId,SchoolYear,InterviewDate,ParentGoals,ParentConcerns,ChildStrengths,Notes,PreferredLanguage,TranslatorNeeded,TranslatorArrangements,ParentSignature,FormData) VALUES (${studentId},${esc(formYear)},${esc(data.signDate||'')},${esc(summary.goals)},${esc(summary.concerns)},${esc(summary.strengths)},${esc(summary.notes)},${esc(summary.prefLang)},${esc(summary.translatorNeeded)},${esc(summary.translatorArrangements)},${esc(data.parentSignature||'')},${esc(jsonData)});
`
                    + trackingTickSQL(studentId, formYear, 'ParentInterview');
                const r = runSQL(sql);
                if (!r.ok) return sendJSON(res, 500, { error: r.error });
                fillFamilyFromForm(studentId, 'interview', 'parent portal');
                /* File the PDF too, so a portal interview is evidence in the child's folder
                   and in the monitoring zip like a staff-entered one. The answers are already
                   saved, so a filing failure is logged, never shown as a failed submit. */
                try {
                    const filed = fileInterviewPdfFromData(studentId, formYear, data, {
                        interviewDate: data.signDate || '', parentSignature: data.parentSignature || '',
                        preferredLanguage: summary.prefLang, translatorNeeded: summary.translatorNeeded,
                        translatorArrangements: summary.translatorArrangements });
                    if (filed.status !== 200) console.error('[PORTAL INTERVIEW PDF] student ' + studentId + ': ' + JSON.stringify(filed.body));
                } catch (e) { console.error('[PORTAL INTERVIEW PDF] student ' + studentId + ': ' + e.message); }
                return sendJSON(res, 200, { success: true });
            }

            sendJSON(res, 400, { error: 'Unknown form type' });
        });
        return;
    }

    // GET parent codes for staff (internal - protected)
    if (req.method === 'GET' && url === '/api/parent-codes') {
        if (!checkAuth(req, res)) return;
        const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ParentCodes')
            CREATE TABLE ParentCodes (
                Id INT IDENTITY(1,1) PRIMARY KEY,
                StudentId INT NOT NULL,
                Code NVARCHAR(10) NOT NULL UNIQUE,
                CreatedAt DATETIME DEFAULT GETDATE()
            );
            SELECT pc.StudentId,pc.Code,e.First_Name,e.Last_Name FROM ParentCodes pc JOIN rptMasterEnrollment e ON pc.StudentId=e.Id ORDER BY e.Last_Name`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = sqlRows(r.data, ['StudentId','Code','First_Name','Last_Name']);
        return sendJSON(res, 200, rows);
    }

    // POST generate parent code (internal - protected)
    if (req.method === 'POST' && url === '/api/parent-codes') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const studentId = parseInt(d.studentId);
            if (!studentId) return sendJSON(res, 400, { error: 'Student ID required' });
            // Generate random 6-char code
            const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
            let code = '';
            for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];

            const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='ParentCodes')
                CREATE TABLE ParentCodes (
                    Id INT IDENTITY(1,1) PRIMARY KEY,
                    StudentId INT NOT NULL,
                    Code NVARCHAR(10) NOT NULL UNIQUE,
                    CreatedAt DATETIME DEFAULT GETDATE()
                );
                IF EXISTS (SELECT 1 FROM ParentCodes WHERE StudentId=${studentId})
                    UPDATE ParentCodes SET Code=${esc(code)} WHERE StudentId=${studentId}
                ELSE
                    INSERT INTO ParentCodes (StudentId,Code) VALUES (${studentId},${esc(code)})`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true, code: code });
        });
        return;
    }

    // POST end conference (internal - protected): the parent's "Join Video Call" banner goes away.
    if (req.method === 'POST' && url === '/api/conference/end') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const studentId = parseInt(d.studentId, 10);
            if (!(studentId > 0)) return sendJSON(res, 400, { error: 'Which child?' });
            const r = runSQL(`IF OBJECT_ID(N'dbo.Conferences', N'U') IS NOT NULL
                UPDATE Conferences SET Active=0 WHERE StudentId=${studentId} AND Active=1`);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (r.sqlError) return sendJSON(res, 500, { error: 'The database refused this change: ' + r.sqlError });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // POST start conference (internal - protected)
    if (req.method === 'POST' && url === '/api/conference') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const studentId = parseInt(d.studentId);
            const meetUrl = d.meetUrl || '';
            const sql = `IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='Conferences')
                CREATE TABLE Conferences (
                    Id INT IDENTITY(1,1) PRIMARY KEY,
                    StudentId INT NOT NULL,
                    MeetUrl NVARCHAR(500),
                    StartedAt DATETIME DEFAULT GETDATE(),
                    Active BIT DEFAULT 1
                );
                UPDATE Conferences SET Active=0 WHERE StudentId=${studentId};
                INSERT INTO Conferences (StudentId,MeetUrl,Active) VALUES (${studentId},${esc(meetUrl)},1)`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    /* GET weekly menus (internal - protected)

       Answers with a status the page can act on. The previous version returned
       200 {} for three different situations — no menu saved, a SQL failure, and a
       value too long to survive sqlcmd — so the page could not tell them apart and
       fell back to its own browser copy in all three. Since a real week's menu is
       well over the 256-character limit that used to apply, that fallback was the
       normal case: the person who typed the menu saw it, nobody else did.

       Now: 200 with saved:true when a row exists, 200 with saved:false when the
       week genuinely has no menu, and 500 when the read failed. */
    if (req.method === 'GET' && url.startsWith('/api/menus')) {
        if (!checkAuth(req, res)) return;
        const week = new URLSearchParams(req.url.split('?')[1] || '').get('week') || '';
        const r = runSQLRows(
            `SELECT PfaData, OtherData FROM WeeklyMenus WHERE WeekKey=${esc(week)}`,
            weeklyMenusEnsureSQL());
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        if (!r.rows.length) return sendJSON(res, 200, { pfa: {}, other: {}, saved: false });

        const parse = v => {
            if (v === null || v === undefined || v === '') return {};
            try { return JSON.parse(v); } catch (e) { return null; }
        };
        const pfa = parse(r.rows[0].PfaData);
        const other = parse(r.rows[0].OtherData);
        // Stored text that will not parse is a real fault, not an empty week.
        if (pfa === null || other === null) {
            return sendJSON(res, 500, { error: 'The saved menu for that week is not valid JSON' });
        }
        return sendJSON(res, 200, { pfa, other, saved: true });
    }

    // POST save weekly menus (internal - protected)
    if (req.method === 'POST' && url === '/api/menus') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const week = d.week || '';
            // Raw JSON; esc() does the quoting and escaping at the point of use.
            const pfaJson = JSON.stringify(d.pfa || {});
            const otherJson = JSON.stringify(d.other || {});
            const sql = weeklyMenusEnsureSQL()
                + `IF EXISTS (SELECT 1 FROM WeeklyMenus WHERE WeekKey=${esc(week)})
                    UPDATE WeeklyMenus SET PfaData=${esc(pfaJson)},OtherData=${esc(otherJson)},UpdatedAt=GETDATE() WHERE WeekKey=${esc(week)}
                ELSE
                    INSERT INTO WeeklyMenus (WeekKey,PfaData,OtherData) VALUES (${esc(week)},${esc(pfaJson)},${esc(otherJson)})`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // GET active conference for parent portal (public - code-authenticated via query)
    if (req.method === 'GET' && url === '/api/parent-portal/conference') {
        const query = req.url.split('?')[1] || '';
        const params = new URLSearchParams(query);
        const code = (params.get('code') || '').trim().toUpperCase();
        if (!code) return sendJSON(res, 400, { error: 'Code required' });
        /* A conference counts as live for 2 hours after it is started, or until staff end
           it. Nothing used to end one, so a test call started weeks ago still told the
           parent "your teacher has started a video conference" every time they signed in. */
        /* Read as rows, not as "any line of output": the text version took the FIRST
           line sqlcmd printed as the meeting link, so a message or an error line also
           read as an active conference and the banner never went away. Only a real
           https link from a conference started in the last 2 hours counts. */
        const r = runSQLRows(`SELECT TOP 1 c.MeetUrl, CONVERT(NVARCHAR(20), c.StartedAt, 120) AS StartedAt
            FROM Conferences c
            JOIN ParentCodes pc ON c.StudentId=pc.StudentId
            WHERE pc.Code=${esc(code)} AND c.Active=1 AND c.StartedAt >= DATEADD(hour, -2, GETDATE())
            ORDER BY c.StartedAt DESC`);
        if (!r.ok) {
            // No Conferences table yet means no conference, not an error for a parent.
            if (/Invalid object name/i.test(String(r.error || ''))) return sendJSON(res, 200, { active: false });
            return sendJSON(res, 500, { error: r.error });
        }
        const row = r.rows[0];
        const meetUrl = row ? String(row.MeetUrl || '').trim() : '';
        if (!/^https:\/\//i.test(meetUrl)) return sendJSON(res, 200, { active: false });
        return sendJSON(res, 200, { active: true, meetUrl: meetUrl, startedAt: row.StartedAt });
    }

    // GET program compliance data (internal - protected)
    if (req.method === 'GET' && url === '/api/compliance') {
        if (!checkAuth(req, res)) return;
        const query = req.url.split('?')[1] || '';
        const params = new URLSearchParams(query);
        const year = params.get('year') || '';
        /* JSON transport: FieldValue is NVARCHAR(MAX) and holds the free-text note
           staff write against a checklist item, which routinely runs past the 256
           characters the pipe-delimited read could carry. */
        const r = runSQLRows(
            `SELECT FieldName, FieldValue FROM ProgramCompliance WHERE SchoolYear=${esc(year)}`,
            complianceEnsureSQL() + 'GO\n');
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const data = {};
        r.rows.forEach(row => {
            const name = row.FieldName;
            if (!name) return;
            const raw = row.FieldValue == null ? '' : String(row.FieldValue);
            data[name] = raw === '1' ? true : raw === '0' ? false : raw;
        });
        return sendJSON(res, 200, data);
    }

    /* GET the files belonging to a staff member.

       A staff member gets exactly the files confirmed as theirs. The director gets
       the same for whoever is asked about, plus the unassigned ones and what the
       filenames suggest, which is the screen where confirming happens.

       A staff member never receives a proposal. An unconfirmed file might be
       someone else's, and "probably yours" is not a standard worth applying to a
       document with a social security number in it. */
    if (req.method === 'GET' && url === '/api/staff-files') {
        const actor = requireActor(req, res);
        if (!actor) return;

        const asked = parseInt(new URLSearchParams(req.url.split('?')[1] || '').get('staffId') || 0, 10);
        // The id is only honoured for the director. For a staff member it comes
        // from the token, so a hand-edited URL changes nothing.
        /* The id is only honoured for the director; for a staff member it comes from
           the token, so a hand-edited URL changes nothing.

           A director may also ask with no id at all. That is the filing screen,
           which is about the library rather than about a person: it wants the
           undecided and set-aside files and no "mine" list. Keeping that off the
           per-person page is the point — a page headed with somebody's name should
           hold their documents and nobody else's.

           admin as well as director, so an administrator signed in as themselves can open
           a colleague's page and see that colleague's paperwork. Without this the chooser
           would change the name at the top and leave the documents showing their own. */
        const staffId = (actor.director || actor.admin) ? asked : parseInt(actor.staffId, 10);

        const links = staffFileLinkMap();
        if (!links.ok) return sendJSON(res, 500, { error: links.error });

        const listed = listStaffFolderFiles();
        if (!listed.ok) {
            /* The library being unreachable is not "no files". Saying so matters:
               a staff member told they have no transcript on file would go and
               request a new one from their college for no reason. */
            return sendJSON(res, 200, {
                staffId: String(staffId), libraryReachable: false,
                reason: listed.error, mine: [], unassigned: [], suggestions: []
            });
        }

        /* This person's documents, confirmed and pending alike. Their own upload is
           theirs to see while it waits, and marked so they know it has not been
           checked yet — hiding it would look like the upload had failed. Empty when
           no id was asked for, which is the filing screen rather than a person. */
        /* A file only counts as "mine" if it is linked to this person AND actually
           resolves to a real file through the SAME resolver the download endpoint uses
           (resolveDocPath). Checking existence with resolveDocPath — not a bare
           fs.existsSync on listed.files — guarantees the listing and the download agree:
           if the button shows, the file can be served. This closes the "button appears
           then 404s" case, which happened when a link/rel drifted from the file the
           download resolver lands on. A linked file that no longer resolves is simply
           dropped from the list (no dead button) rather than shown. */
        const mine = staffId
            ? listed.files
                .map(f => ({ file: f, link: staffFileLinkFor(links, f.rel) }))
                .filter(x => x.link && x.link.staffId === String(staffId))
                .filter(x => {
                    const full = resolveDocPath(x.file.rel);
                    try { return !!full && fs.existsSync(full) && fs.statSync(full).isFile(); }
                    catch (e) { return false; }
                })
            : [];
        const body = {
            staffId: staffId ? String(staffId) : '',
            libraryReachable: true,
            mine: mine.map(x => ({
                name: x.file.name, category: x.file.category, rel: x.file.rel,
                status: x.link.status,
                uploadedDate: x.link.uploadedDate || ''
            })),
            /* The self-service categories, and whether they already hold one.

               Both are reported rather than only the gaps, because a transcript is
               not a one-time thing: somebody finishing a course has a newer one, and
               with only the missing ones offered there was no way to send it. A
               replacement never overwrites — the upload names itself by date and the
               old copy stays — so this adds a version rather than losing evidence. */
            uploadable: staffId
                ? Object.keys(STAFF_UPLOADABLE).map(key => ({
                    key: key,
                    folder: STAFF_UPLOADABLE[key],
                    hasOne: mine.some(x => x.file.folder === STAFF_UPLOADABLE[key])
                }))
                : []
        };

        /* The filing lists are for the director and only ever reach the filing
           screen, which asks without a staff id. A request that names a person gets
           that person's files and nothing else, so the per-person page cannot show
           somebody a document that has not been confirmed as theirs — or one that
           has been set aside as nobody's. */
        if (actor.director && !staffId) {
            const r = runSQLRows(`SELECT Id, ISNULL(Name,'') AS Name FROM Staff WHERE ISNULL(Active,1)=1`,
                staffEnsureSQL() + 'GO\n');
            if (!r.ok) return sendJSON(res, 500, { error: r.error });

            /* Handed in by staff and not yet looked at. First list on the filing
               screen, because somebody is waiting on it — unlike the rest of the
               pile, which has been sitting there for years. */
            body.pending = listed.files
                .map(f => ({ file: f, link: staffFileLinkFor(links, f.rel) }))
                .filter(x => x.link && x.link.status === 'Pending' && x.link.staffId !== '0')
                .map(x => ({
                    name: x.file.name, category: x.file.category, rel: x.file.rel,
                    staffId: x.link.staffId,
                    uploadedBy: x.link.uploadedBy,
                    uploadedDate: x.link.uploadedDate
                }));

            /* Set aside as not being anyone's personnel file. Reported back rather
               than simply omitted, so a file put here by mistake can be found and
               undone instead of quietly disappearing from every list there is. */
            body.misc = listed.files
                .map(f => ({ file: f, link: staffFileLinkFor(links, f.rel) }))
                .filter(x => x.link && x.link.staffId === '0')
                .map(x => ({ name: x.file.name, category: x.file.category, rel: x.file.rel }));

            const unassigned = listed.files.filter(f => !staffFileLinkFor(links, f.rel));
            body.unassigned = unassigned.map(f => {
                // What this filename looks like across the whole roster, best first,
                // so a file can be filed against the right person in one pass.
                const guesses = r.rows
                    .map(s => {
                        const m = proposeStaffMatch(f.name, s.Name);
                        return m ? { staffId: String(s.Id), name: String(s.Name), confidence: m.confidence, why: m.why } : null;
                    })
                    .filter(Boolean)
                    .sort((a, b) => (a.confidence === b.confidence ? 0 : a.confidence === 'firm' ? -1 : 1));
                return { name: f.name, category: f.category, rel: f.rel, guesses: guesses };
            });
            // Called out separately: a file matching nobody is usually a former
            // member of staff, and leaving it silent looks like an oversight.
            body.matchesNobody = body.unassigned
                .filter(f => !f.guesses.length)
                .map(f => ({ name: f.name, category: f.category }));
            // The roster, so the filing screen can offer names without a second call.
            body.staff = r.rows.map(s => ({ staffId: String(s.Id), name: String(s.Name) }));
        }

        return sendJSON(res, 200, body);
    }

    /* POST link a file to a staff member, or unlink it by sending no staffId.
       Director only: this is the confirmation step, so it cannot be self-served. */
    if (req.method === 'POST' && url === '/api/staff-file-link') {
        if (!checkAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const rel = String((d && d.rel) || '').replace(/\\/g, '/').trim();
            if (!rel) return sendJSON(res, 400, { error: 'Which file?' });

            /* Confined to the Staff folder and required to exist. Without the first
               check this endpoint would file any path in the library — including a
               child's record — against a staff member, and then serve it to them. */
            if (!rel.startsWith(STAFF_DOC_ROOT_FOLDER + '/')) {
                return sendJSON(res, 400, { error: 'That file is not in the Staff folder' });
            }
            const full = resolveDocPath(rel);
            if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
                return sendJSON(res, 404, { error: 'No such file in the library' });
            }

            /* Three outcomes, not two: filed against a person, set aside as not
               being anybody's personnel file, or put back to undecided.

               "Misc" is recorded as a link to staff 0 rather than as a deletion,
               because a deleted row means "nobody has looked at this yet" and that
               is the opposite of what happened. Staff ids start at 1, so 0 can
               never collide with a real person, and the row keeps the file out of
               the pending list while leaving it visible and reversible.

               Nothing is moved or deleted on disk. Three of these files belong to
               former staff and are still the centre's records; the only thing being
               decided here is whether they appear on somebody's own page. */
            const misc = !!(d && d.misc);
            const staffId = misc ? 0 : parseInt((d && d.staffId) || 0, 10);

            if (!misc && !staffId) {
                const w = runSQL(staffFileLinksEnsureSQL() + 'GO\n'
                    + `DELETE FROM StaffFileLinks WHERE RelPath=${esc(rel)}`);
                if (!w.ok) return sendJSON(res, 500, { error: w.error });
                return sendJSON(res, 200, { success: true, linked: false });
            }

            /* One owner per file, so re-filing replaces rather than adds. A file
               with two owners would show up on two people's pages, and the second
               person seeing it is the failure this whole table exists to prevent.

               Anything the director files here is confirmed by the act of filing it,
               which is also how a pending upload gets approved: the same button,
               against the person it was handed in for. */
            const w = runSQL(staffFileLinksEnsureSQL() + 'GO\n'
                + `DELETE FROM StaffFileLinks WHERE RelPath=${esc(rel)};\n`
                + `INSERT INTO StaffFileLinks (StaffId, RelPath, Status, LinkedBy, LinkedDate)`
                + ` VALUES (${staffId}, ${esc(rel)}, ${esc('Confirmed')}, ${esc('director')},`
                + ` ${esc(new Date().toISOString())})`);
            if (!w.ok) return sendJSON(res, 500, { error: w.error });
            return sendJSON(res, 200, { success: true, linked: true });
        });
    }

    /* POST hand in a missing document — the handler is below, after the two Staff
       Attainments ingest routes. Removing a chase: most teaching records have no
       semester hours because the office does not have the transcript, and asking the
       person who already owns a copy is quicker than asking their college again. */

    /* ── Staff Attainments ingest: PREVIEW ──────────────────────────────────
       Admin (Clete/Megan) uploads the Gateways Staff Education and Credentials PDF.
       We save it (replacing the current copy), run pdftotext, parse it per person,
       match each to a Staff row by Registry N-number (name fallback), and return
       current-vs-proposed for each. NOTHING is written here — the admin approves in
       the UI, then /api/staff-attainments-apply does the writes. */
    if (req.method === 'POST' && url.startsWith('/api/staff-attainments-preview')) {
        const actor = requireActor(req, res);
        if (!actor) return;
        if (!(actor.director || actor.admin)) {
            return sendJSON(res, 403, { error: 'Only an administrator can refresh staff records.' });
        }

        let chunks = [];
        let total = 0;
        let tooBig = false;
        req.on('data', chunk => {
            total += chunk.length;
            if (total > STAFF_UPLOAD_MAX_BYTES) { tooBig = true; return; }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooBig) return sendJSON(res, 413, { error: 'That file is over 15 MB.' });
            const buf = Buffer.concat(chunks);
            const boundary = (req.headers['content-type'] || '').split('boundary=')[1];
            if (!boundary) return sendJSON(res, 400, { error: 'No file was received.' });

            // Same hand-rolled multipart handling as /api/staff-file-upload.
            const parts = buf.toString('binary').split('--' + boundary);
            let fileData = null;
            for (const part of parts) {
                if (!part.includes('filename=')) continue;
                const nameMatch = part.match(/filename="([^"]+)"/);
                if (!nameMatch || !nameMatch[1]) continue;
                if (path.extname(nameMatch[1]).toLowerCase() !== '.pdf') {
                    return sendJSON(res, 400, { error: 'Please upload the Gateways report as a PDF.' });
                }
                const headerEnd = part.indexOf('\r\n\r\n');
                if (headerEnd < 0) continue;
                fileData = Buffer.from(part.slice(headerEnd + 4, part.lastIndexOf('\r\n')), 'binary');
                break;
            }
            if (!fileData || !fileData.length) return sendJSON(res, 400, { error: 'No PDF found in that upload.' });

            // Save/replace the current copy beside the app.
            try {
                if (!fs.existsSync(ATTAINMENTS_DIR)) fs.mkdirSync(ATTAINMENTS_DIR, { recursive: true });
                fs.writeFileSync(path.join(ATTAINMENTS_DIR, ATTAINMENTS_FILE), fileData);
            } catch (e) {
                return sendJSON(res, 500, { error: 'Could not save the file: ' + e.message });
            }

            // Extract text.
            const ex = pdfToText(path.join(ATTAINMENTS_DIR, ATTAINMENTS_FILE));
            if (!ex.ok) {
                return sendJSON(res, 500, {
                    error: 'The file was saved, but the server could not read the PDF. This needs '
                         + 'pdftotext installed on the server (Poppler). Details: ' + ex.error
                });
            }

            const entries = parseAttainments(ex.text);
            if (!entries.length) {
                return sendJSON(res, 422, {
                    error: 'The PDF was read but no staff records were recognised in it. Is it the '
                         + 'Gateways "Staff Education and Credentials" report?'
                });
            }

            // Load the current staff rows to match against.
            const sr = runSQLRows(
                `SELECT Id, ISNULL(Name,'') AS Name, ISNULL(RegistryId,'') AS RegistryId,
                        ISNULL(EceCredentials,'') AS EceCredentials, ISNULL(Gateways,'') AS Gateways,
                        ISNULL(Notes,'') AS Notes, ISNULL(CAST(Active AS INT),1) AS Active
                 FROM Staff`,
                staffEnsureSQL() + 'GO\n');
            if (!sr.ok) return sendJSON(res, 500, { error: sr.error });
            /* Active staff are matched first. Former staff stay in the list ONLY so that someone
               who no longer works here is recognised and left out of the preview, instead of
               showing up as "not matched". People the centre leaves out of ExceleRate (Clete)
               are dropped the same way. */
            const staff = sr.rows.slice().sort((a, b) => (parseInt(b.Active, 10) || 0) - (parseInt(a.Active, 10) || 0));
            const leftOut = row => !!row && (String(row.Active) === '0' || /^clete\b/i.test(row.Name));

            const norm = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
            const rd = String(ex.text || '').match(/Report as of:\s*(\d{1,2}\/\d{1,2}\/\d{4})/i);
            const reportDate = rd ? rd[1] : '';
            const results = entries.map(entry => {
                // Match on Registry N-number first; fall back to normalised name.
                let row = staff.find(r => r.RegistryId && entry.registryId
                    && r.RegistryId.toUpperCase() === entry.registryId);
                let matchBy = row ? 'registry' : '';
                if (!row && entry.name) {
                    row = staff.find(r => norm(r.Name) === norm(entry.name));
                    if (row) matchBy = 'name';
                }
                const proposal = attainmentProposal(entry, reportDate);
                const out = {
                    parsedName: entry.name,
                    registryId: entry.registryId,
                    credentials: entry.credentials,
                    pending: entry.pending,
                    matched: !!row,
                    matchBy: matchBy
                };
                if (row) {
                    out.staffId = row.Id;
                    out.staffName = row.Name;
                    out.current = { gateways: row.Gateways, notes: row.Notes, eceCredentials: row.EceCredentials };
                    out.proposed = {
                        gateways: proposal.gateways,
                        /* The report's line replaces the old Gateways-derived text, but a
                           sentence the office starts with "Office note:" is the office's own
                           (e.g. something Gateways is waiting on from a third party) and is
                           kept, first, ahead of the report line. */
                        notes: ((String(row.Notes || '').match(/Office note:[\s\S]*?\.(?=\s|$)/g) || [])
                            .concat([proposal.notes]).join(' ')),
                        eceCredentials: mergeHeldCredentials(row.EceCredentials, proposal.held)
                    };
                    // Flag whether anything actually changes, so the UI can show "no change".
                    out.changed = (out.proposed.gateways && out.proposed.gateways !== row.Gateways)
                        || (out.proposed.notes !== row.Notes)
                        || (out.proposed.eceCredentials !== row.EceCredentials);
                }
                if (row && leftOut(row)) return null;
                return out;
            }).filter(Boolean);

            console.log('[ATTAINMENTS] parsed ' + entries.length + ' entries, kept ' + results.length
                + ', matched ' + results.filter(r => r.matched).length);
            return sendJSON(res, 200, { success: true, count: results.length, results: results });
        });
        return;
    }

    /* ── Staff Attainments ingest: APPLY ────────────────────────────────────
       Writes the changes the admin approved in the preview. Body is
       { changes: [ { staffId, gateways, notes } ] }. Admin only. An admin applying
       is the office maintaining the record, so it stays reviewed. */
    if (req.method === 'POST' && url === '/api/staff-attainments-apply') {
        const actor = requireActor(req, res);
        if (!actor) return;
        if (!(actor.director || actor.admin)) {
            return sendJSON(res, 403, { error: 'Only an administrator can update staff records.' });
        }
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const changes = Array.isArray(d.changes) ? d.changes : [];
            if (!changes.length) return sendJSON(res, 400, { error: 'Nothing to apply.' });

            const applied = [];
            const failed = [];
            for (const c of changes) {
                const id = parseInt(c.staffId, 10);
                if (!id) { failed.push({ staffId: c.staffId, error: 'no id' }); continue; }
                const sets = [];
                if (typeof c.gateways === 'string' && c.gateways.trim()) sets.push(`Gateways=${esc(c.gateways)}`);
                if (typeof c.notes === 'string') sets.push(`Notes=${esc(c.notes)}`);
                if (typeof c.eceCredentials === 'string') sets.push(`EceCredentials=${esc(c.eceCredentials)}`);
                if (!sets.length) { failed.push({ staffId: id, error: 'nothing to set' }); continue; }
                /* Notes are replaced by the refresh, so the previous text is copied to
                   StaffNotesArchive first. Nothing the office wrote is unrecoverable. */
                const archive = (typeof c.notes === 'string')
                    ? `IF OBJECT_ID(N'dbo.StaffNotesArchive', N'U') IS NULL
CREATE TABLE dbo.StaffNotesArchive (
    Id INT IDENTITY(1,1) PRIMARY KEY, StaffId INT NOT NULL, Notes NVARCHAR(MAX),
    EceCredentials NVARCHAR(MAX), ArchivedAt DATETIME DEFAULT GETDATE(), Reason NVARCHAR(100));
GO
INSERT INTO StaffNotesArchive (StaffId, Notes, EceCredentials, Reason)
    SELECT Id, Notes, EceCredentials, N'Gateways attainments refresh' FROM Staff
    WHERE Id=${id} AND (ISNULL(Notes,'')<>'' OR ISNULL(EceCredentials,'')<>'');
GO
`
                    : '';
                if (archive) {
                    const ar = runSQL(staffEnsureSQL() + 'GO\n' + archive);
                    if (!ar.ok || ar.sqlError) {
                        failed.push({ staffId: id, error: 'could not archive the old notes first: ' + (ar.error || ar.sqlError) });
                        continue;      // never overwrite what could not be saved elsewhere
                    }
                }
                const sql = staffEnsureSQL() + 'GO\n'
                    + `UPDATE Staff SET ${sets.join(',')},UpdatedAt=GETDATE() WHERE Id=${id}`;
                const r = runSQL(sql);
                if (!r.ok || r.sqlError) { failed.push({ staffId: id, error: r.error || r.sqlError }); continue; }
                applied.push(id);
            }
            console.log('[ATTAINMENTS] applied ' + applied.length + ', failed ' + failed.length);
            return sendJSON(res, 200, { success: failed.length === 0, applied: applied, failed: failed });
        });
        return;
    }

    /* ── PDR ingest: PREVIEW (one person) ───────────────────────────────────
       Admin uploads ONE staff member's Professional Development Record PDF from
       that person's record. ?staffId= names whose record is open. We read the PDR,
       pull college hours / transcript status / current-year PD hours, confirm the
       PDR's Registry number matches that record, and return current-vs-proposed.
       Writes nothing — the admin approves, then /api/staff-pdr-apply writes. */
    if (req.method === 'POST' && url.startsWith('/api/staff-pdr-preview')) {
        const actor = requireActor(req, res);
        if (!actor) return;
        const askedId = parseInt(new URLSearchParams(req.url.split('?')[1] || '').get('staffId') || 0, 10);
        if (!askedId) return sendJSON(res, 400, { error: 'Which staff member? (no staffId)' });
        // A staff member may refresh their OWN record from their PDR; an admin, anyone's.
        if (!actorMayTouch(actor, askedId)) {
            return sendJSON(res, 403, { error: 'You can only update your own record from a PDR.' });
        }

        let chunks = [];
        let total = 0;
        let tooBig = false;
        req.on('data', chunk => {
            total += chunk.length;
            if (total > STAFF_UPLOAD_MAX_BYTES) { tooBig = true; return; }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooBig) return sendJSON(res, 413, { error: 'That file is over 15 MB.' });
            const buf = Buffer.concat(chunks);
            const boundary = (req.headers['content-type'] || '').split('boundary=')[1];
            if (!boundary) return sendJSON(res, 400, { error: 'No file was received.' });

            const parts = buf.toString('binary').split('--' + boundary);
            let fileData = null;
            for (const part of parts) {
                if (!part.includes('filename=')) continue;
                const nameMatch = part.match(/filename="([^"]+)"/);
                if (!nameMatch || !nameMatch[1]) continue;
                if (path.extname(nameMatch[1]).toLowerCase() !== '.pdf') {
                    return sendJSON(res, 400, { error: 'Please upload the PDR as a PDF.' });
                }
                const headerEnd = part.indexOf('\r\n\r\n');
                if (headerEnd < 0) continue;
                fileData = Buffer.from(part.slice(headerEnd + 4, part.lastIndexOf('\r\n')), 'binary');
                break;
            }
            if (!fileData || !fileData.length) return sendJSON(res, 400, { error: 'No PDF found in that upload.' });

            // Scratch file the server owns; overwritten each time.
            const tmp = path.join(ATTAINMENTS_DIR, '_pdr_scratch.pdf');
            try {
                if (!fs.existsSync(ATTAINMENTS_DIR)) fs.mkdirSync(ATTAINMENTS_DIR, { recursive: true });
                fs.writeFileSync(tmp, fileData);
            } catch (e) {
                return sendJSON(res, 500, { error: 'Could not save the file: ' + e.message });
            }

            const ex = pdfToText(tmp);
            if (!ex.ok) {
                return sendJSON(res, 500, {
                    error: 'Could not read the PDF. This needs pdftotext (Poppler) on the server. '
                         + 'Details: ' + ex.error
                });
            }
            const pdr = parsePdr(ex.text);

            // Load the record whose page is open.
            const sr = runSQLRows(
                `SELECT Id, ISNULL(Name,'') AS Name, ISNULL(RegistryId,'') AS RegistryId,
                        ISNULL(SemesterHoursTotal,'') AS SemesterHoursTotal,
                        ISNULL(SemesterHoursEce,'') AS SemesterHoursEce,
                        ISNULL(TranscriptOnFile,'') AS TranscriptOnFile,
                        ISNULL(PdHoursYtd,'') AS PdHoursYtd, ISNULL(PdHoursYear,'') AS PdHoursYear,
                        ISNULL(PdContentAreas,'') AS PdContentAreas, ISNULL(PdCourses,'') AS PdCourses
                 FROM Staff WHERE Id=${askedId}`, staffEnsureSQL() + 'GO\n');
            if (!sr.ok) return sendJSON(res, 500, { error: sr.error });
            if (!sr.rows.length) return sendJSON(res, 404, { error: 'Staff record not found.' });
            const row = sr.rows[0];

            // Guard: the PDR must belong to this person. Registry number is the check.
            const idMismatch = pdr.registryId && row.RegistryId
                && pdr.registryId.toUpperCase() !== row.RegistryId.toUpperCase();

            /* File a persistent copy in the person's PDR folder so the newest can be
               opened later, unless the Registry number says it is someone else's — a
               mismatched PDR must never be filed against this record. Best-effort: a
               filing problem is reported but does not fail the preview. */
            let filedPdr = null;
            if (!idMismatch) {
                const filed = fileStaffPdr(askedId, row.Name, fileData);
                if (filed.ok) {
                    filedPdr = { rel: filed.rel, name: filed.name };
                    console.log('[PDR] filed ' + filed.rel);
                } else {
                    console.error('[PDR] could not file:', filed.error);
                }
            }

            const thisYear = String(new Date().getFullYear());
            // The per-area breakdown is stored as a compact JSON string, e.g.
            // {"HGD":23,"HSW":12,...}. Only propose it when the parse reconciled.
            const areasJson = pdr.contentAreas ? JSON.stringify(pdr.contentAreas) : '';
            // The Section Two course list, stored as a JSON array; only propose it when
            // at least one course was read.
            const coursesJson = (pdr.courses && pdr.courses.length) ? JSON.stringify(pdr.courses) : '';
            const proposed = {
                semesterHoursTotal: pdr.totalCreditHours != null ? String(pdr.totalCreditHours) : row.SemesterHoursTotal,
                semesterHoursEce:   pdr.eceCdHours != null ? String(pdr.eceCdHours) : row.SemesterHoursEce,
                transcriptOnFile:   pdr.transcriptReviewed ? 'On file with Gateways' : row.TranscriptOnFile,
                pdHoursYtd:         String(pdr.pdHoursThisYear),
                pdHoursYear:        thisYear,
                pdContentAreas:     areasJson || row.PdContentAreas,
                pdCourses:          coursesJson || row.PdCourses
            };
            const current = {
                semesterHoursTotal: row.SemesterHoursTotal,
                semesterHoursEce:   row.SemesterHoursEce,
                transcriptOnFile:   row.TranscriptOnFile,
                pdHoursYtd:         row.PdHoursYtd,
                pdHoursYear:        row.PdHoursYear,
                pdContentAreas:     row.PdContentAreas,
                pdCourses:          row.PdCourses
            };

            console.log('[PDR] parsed ' + (pdr.registryId || '?') + ' for staff ' + askedId
                + ' (PD ' + pdr.pdHoursThisYear + ' hrs ' + thisYear + ', ' + pdr.trainingRowsCounted + ' rows)');

            return sendJSON(res, 200, {
                success: true,
                staffId: row.Id,
                staffName: row.Name,
                parsedName: pdr.name,
                parsedRegistry: pdr.registryId,
                idMismatch: idMismatch,
                filedPdr: filedPdr,
                current: current,
                proposed: proposed,
                extracted: {
                    totalCreditHours: pdr.totalCreditHours,
                    eceCdHours: pdr.eceCdHours,
                    eceRelatedHours: pdr.eceRelatedHours,
                    transcriptReviewed: pdr.transcriptReviewed,
                    pdHoursThisYear: pdr.pdHoursThisYear,
                    trainingRowsCounted: pdr.trainingRowsCounted,
                    year: thisYear,
                    contentAreas: pdr.contentAreas,
                    contentAreasTotal: pdr.contentAreasTotal,
                    courses: pdr.courses
                }
            });
        });
        return;
    }

    /* ── PDR ingest: APPLY (one person) ─────────────────────────────────────
       Writes the approved PDR-derived fields to one Staff row. A staff member may
       apply to their OWN record; an admin, to anyone's. */
    if (req.method === 'POST' && url === '/api/staff-pdr-apply') {
        const actor = requireActor(req, res);
        if (!actor) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const id = parseInt(d.staffId, 10);
            if (!id) return sendJSON(res, 400, { error: 'staffId required' });
            if (!actorMayTouch(actor, id)) {
                return sendJSON(res, 403, { error: 'You can only update your own record from a PDR.' });
            }
            const map = [
                ['SemesterHoursTotal', 'semesterHoursTotal'],
                ['SemesterHoursEce', 'semesterHoursEce'],
                ['TranscriptOnFile', 'transcriptOnFile'],
                ['PdHoursYtd', 'pdHoursYtd'],
                ['PdHoursYear', 'pdHoursYear'],
                ['PdContentAreas', 'pdContentAreas'],
                ['PdCourses', 'pdCourses']
            ];
            const sets = map.filter(([, k]) => typeof d[k] === 'string' && d[k] !== undefined)
                .map(([c, k]) => `${c}=${esc(d[k])}`);
            if (!sets.length) return sendJSON(res, 400, { error: 'Nothing to apply.' });
            const sql = staffEnsureSQL() + 'GO\n'
                + `UPDATE Staff SET ${sets.join(',')},UpdatedAt=GETDATE() WHERE Id=${id}`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (r.sqlError) return sendJSON(res, 500, { error: 'The database refused this change: ' + r.sqlError });
            console.log('[PDR] applied to staff ' + id);
            return sendJSON(res, 200, { success: true });
        });
        return;
    }

    /* ── Work History extract (best-effort prefill) ─────────────────────────
       Reads a staff member's completed Work History / Work Experience form from the
       document library and returns the fields it can recognise, so the electronic
       PD75a form can be pre-filled for review. Read-only: nothing is written here,
       and the client only fills blanks the person has not already answered.

       Scope matches the download rule: a director may read anyone's; a staff member
       only their own. */
    if (req.method === 'GET' && url.startsWith('/api/staff-work-history-extract')) {
        const actor = requireActor(req, res);
        if (!actor) return;
        const asked = parseInt(new URLSearchParams(req.url.split('?')[1] || '').get('staffId') || 0, 10);
        const staffId = (actor.director || actor.admin) ? asked : parseInt(actor.staffId, 10);
        if (!staffId) return sendJSON(res, 400, { error: 'staffId required' });
        if (!actorMayTouch(actor, staffId)) {
            return sendJSON(res, 403, { error: 'You can only read your own work history.' });
        }

        // Find that person's confirmed Work-history-form files in the library.
        const listed = listStaffFolderFiles();
        if (!listed.ok) {
            return sendJSON(res, 200, { found: false, reason: listed.error });
        }
        const links = staffFileLinkMap();
        if (!links.ok) return sendJSON(res, 500, { error: links.error });

        const wanted = String(staffId);
        const candidates = listed.files
            .filter(f => /work history/i.test(f.folder) || /work history/i.test(f.category))
            .map(f => ({ f, link: staffFileLinkFor(links, f.rel) }))
            // Confirmed as this person's, and a PDF we can read.
            .filter(x => x.link && x.link.staffId === wanted
                && path.extname(x.f.name).toLowerCase() === '.pdf')
            // Newest first, so the most recent form wins if there is more than one.
            .sort((a, b) => String(b.link.uploadedDate || '').localeCompare(String(a.link.uploadedDate || '')));

        if (!candidates.length) {
            return sendJSON(res, 200, {
                found: false,
                reason: 'No Work History form is on file for this person yet.'
            });
        }

        const chosen = candidates[0];
        const full = resolveDocPath(chosen.f.rel);
        if (!full || !fs.existsSync(full)) {
            return sendJSON(res, 200, { found: false, reason: 'The file on record could not be located.' });
        }

        const ex = pdfToText(full);
        if (!ex.ok) {
            return sendJSON(res, 200, {
                found: false,
                reason: 'Could not read the PDF. The server needs pdftotext (Poppler). ' + ex.error
            });
        }

        const parsed = parseWorkHistory(ex.text);
        console.log('[WORK HISTORY] extracted ' + parsed.fieldCount + ' fields for staff '
            + staffId + ' from "' + chosen.f.name + '"');
        return sendJSON(res, 200, {
            found: parsed.fieldCount > 0,
            sourceFile: chosen.f.name,
            fieldCount: parsed.fieldCount,
            fields: parsed.fields
        });
    }

    /* ── A staff member hands in their own transcript / Gateways report ──────
       It lands as Pending, so it is visible to them and waiting for the office
       rather than silently becoming verified evidence. A staff member uploads only
       against themselves — the id comes from the token, never the request. */
    if (req.method === 'POST' && url.startsWith('/api/staff-file-upload')) {
        const actor = requireActor(req, res);
        if (!actor) return;

        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        const categoryKey = String(qs.get('category') || '').trim().toLowerCase();
        const folder = STAFF_UPLOADABLE[categoryKey];
        if (!folder) {
            return sendJSON(res, 400, {
                error: 'That is not something you can hand in here. Transcripts and Gateways '
                     + 'reports only.'
            });
        }

        const asked = parseInt(qs.get('staffId') || 0, 10);
        const staffId = (actor.director || actor.admin) ? asked : parseInt(actor.staffId, 10);
        if (!staffId) return sendJSON(res, 400, { error: 'Which staff member?' });
        if (!actorMayTouch(actor, staffId)) {
            return sendJSON(res, 403, { error: 'You can only hand in your own documents' });
        }

        const DOC_ROOT = findDocRoot();
        if (!DOC_ROOT) {
            return sendJSON(res, 500, { error: 'The document library is not reachable from the server.' });
        }
        const destDir = path.join(DOC_ROOT, STAFF_DOC_ROOT_FOLDER, folder);
        if (!fs.existsSync(destDir)) {
            return sendJSON(res, 500, { error: 'No "' + folder + '" folder in the library.' });
        }

        // Name it after the person, so the file is identifiable in the folder even
        // to somebody browsing the library rather than using this application.
        const who = runSQLRows(`SELECT ISNULL(Name,'') AS Name FROM Staff WHERE Id=${staffId}`);
        if (!who.ok) return sendJSON(res, 500, { error: who.error });
        const personName = who.rows[0] ? String(who.rows[0].Name || '') : '';
        if (!personName) return sendJSON(res, 404, { error: 'Staff record not found' });

        let chunks = [];
        let total = 0;
        let tooBig = false;
        req.on('data', chunk => {
            total += chunk.length;
            // Stop accumulating once over the limit rather than buffering a huge body.
            if (total > STAFF_UPLOAD_MAX_BYTES) { tooBig = true; return; }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (tooBig) {
                return sendJSON(res, 413, {
                    error: 'That file is over 15 MB. A scan saved as a PDF is usually well under.'
                });
            }
            const buf = Buffer.concat(chunks);
            const boundary = (req.headers['content-type'] || '').split('boundary=')[1];
            if (!boundary) return sendJSON(res, 400, { error: 'No boundary' });

            /* Same multipart handling as the proof-of-income upload. Crude, and kept
               deliberately consistent with it rather than introducing a second way
               of doing the same thing in one codebase. */
            const parts = buf.toString('binary').split('--' + boundary);
            for (const part of parts) {
                if (!part.includes('filename=')) continue;
                const nameMatch = part.match(/filename="([^"]+)"/);
                if (!nameMatch || !nameMatch[1]) continue;

                const ext = path.extname(nameMatch[1]).toLowerCase();
                if (!STAFF_UPLOAD_EXTS.includes(ext)) {
                    return sendJSON(res, 400, {
                        error: 'Please send a PDF or a photo (' + STAFF_UPLOAD_EXTS.join(', ') + ').'
                    });
                }
                const headerEnd = part.indexOf('\r\n\r\n');
                if (headerEnd < 0) continue;
                const fileData = Buffer.from(part.slice(headerEnd + 4, part.lastIndexOf('\r\n')), 'binary');
                if (!fileData.length) return sendJSON(res, 400, { error: 'That file was empty.' });

                const stamp = new Date().toISOString().slice(0, 10);
                const label = categoryKey === 'transcript' ? 'Transcript' : 'Gateways Education Report';
                const safePerson = personName.replace(/[^A-Za-z0-9 ]/g, '').trim();
                let base = safePerson + ' - ' + label + ' handed in ' + stamp;
                // Never overwrite. A second copy on the same day is a new file, not a
                // replacement, because the first one may already be someone's evidence.
                let fileName = base + ext;
                let n = 2;
                while (fs.existsSync(path.join(destDir, fileName))) {
                    fileName = base + ' (' + n + ')' + ext;
                    n++;
                }

                try {
                    fs.writeFileSync(path.join(destDir, fileName), fileData);
                } catch (e) {
                    return sendJSON(res, 500, { error: 'Could not save it: ' + e.message });
                }

                const rel = STAFF_DOC_ROOT_FOLDER + '/' + folder + '/' + fileName;
                const w = runSQL(staffFileLinksEnsureSQL() + 'GO\n'
                    + `DELETE FROM StaffFileLinks WHERE RelPath=${esc(rel)};\n`
                    + `INSERT INTO StaffFileLinks (StaffId, RelPath, Status, UploadedBy, UploadedDate)`
                    + ` VALUES (${staffId}, ${esc(rel)}, ${esc('Pending')}, ${esc(personName)},`
                    + ` ${esc(new Date().toISOString())})`);
                if (!w.ok) return sendJSON(res, 500, { error: w.error });

                console.log('[STAFF FILE] ' + personName + ' handed in ' + rel);
                return sendJSON(res, 200, { success: true, name: fileName, status: 'Pending' });
            }
            return sendJSON(res, 400, { error: 'No file found in that upload.' });
        });
        return;
    }

    /* GET one personnel file.

       Separate from /api/doc-file because that one answers to the shared password
       and hands over anything in the library. This one asks whose file it is first,
       so a staff member can only ever pull a document confirmed as theirs. */
    if (req.method === 'GET' && url.startsWith('/api/staff-file-download')) {
        const actor = requireActor(req, res);
        if (!actor) return;
        /* Parse the path param by hand rather than through URLSearchParams. The client
           sends encodeURIComponent(rel); URLSearchParams.get() additionally turns any
           literal '+' into a space, so a filename containing '+' (or other characters it
           treats specially) would resolve to the wrong name and 404 even though the
           file is on disk. Pulling the raw value and decodeURIComponent-ing it round-
           trips exactly what the listing produced. */
        const rawQ = req.url.split('?')[1] || '';
        let rel = '';
        for (const pair of rawQ.split('&')) {
            const eq = pair.indexOf('=');
            if (eq === -1) continue;
            if (pair.slice(0, eq) === 'path') {
                try { rel = decodeURIComponent(pair.slice(eq + 1)); }
                catch (e) { rel = pair.slice(eq + 1); }
                break;
            }
        }
        rel = String(rel).replace(/\\/g, '/').trim();
        if (!rel.startsWith(STAFF_DOC_ROOT_FOLDER + '/')) {
            res.writeHead(404); return res.end('Not found');
        }

        /* A centre admin (Clete/Megan/Sara, or the shared password) may open anyone's
           file — same rule as the /api/staff-files listing above, which scopes by
           (actor.director || actor.admin). This guard previously checked only
           actor.director, so an admin signed in AS THEMSELVES (director:false,
           admin:true) fell into the ownership check and got a 404 opening a COLLEAGUE's
           PDR — the file was fine, the caller was simply wrongly treated as non-admin.
           Everyone else may only open a file confirmed as theirs. */
        if (!actor.director && !actor.admin) {
            const links = staffFileLinkMap();
            if (!links.ok) return sendJSON(res, 500, { error: links.error });
            const link = staffFileLinkFor(links, rel);
            // Pending counts as theirs: they handed it in, so they may read it back.
            if (!link || link.staffId !== String(actor.staffId)) {
                // Deliberately 404 and not 403: whether a file exists at all is
                // not something to confirm to someone it does not belong to.
                res.writeHead(404); return res.end('Not found');
            }
        }

        const full = resolveDocPath(rel);
        if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
            res.writeHead(404); return res.end('Not found');
        }
        const ext = path.extname(full).toLowerCase();
        // Read fully then send in one write. Streaming never completes against this
        // server's HTTPS response — see the note on /api/doc-file.
        let buf;
        try {
            buf = fs.readFileSync(full);
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            return res.end('Could not read that document');
        }
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Content-Length': buf.length,
            'Content-Disposition': (['.pdf', '.png', '.jpg', '.jpeg', '.txt'].includes(ext)
                ? 'inline' : 'attachment')
                + '; filename="' + path.basename(full).replace(/"/g, '') + '"',
            'X-Content-Type-Options': 'nosniff'
        });
        return res.end(buf);
    }

    /* POST staff sign-in. The only endpoint here that is reachable without a
       credential, because it is the one that issues them.

       Answers the same "that did not match" for an unknown login name and a wrong
       password. Distinguishing them would let anyone confirm who works here by
       trying names, and the roster is not something a public page should hand out.

       The staff list is deliberately not returned by this endpoint either, for the
       same reason: someone signing in types their name, they do not pick it from a
       list of everybody. */
    if (req.method === 'POST' && url === '/api/staff-login') {
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const login = String((d && d.login) || '').trim();
            const password = String((d && d.password) || '');
            if (!login || !password) {
                return sendJSON(res, 400, { error: 'Enter your name and password' });
            }

            // Enrols anyone who does not have an account yet, including a new hire.
            const seeded = ensureStaffCredentials();
            if (!seeded.ok) return sendJSON(res, 500, { error: seeded.error });

            const got = staffCredentialRow(login);
            if (!got.ok) return sendJSON(res, 500, { error: got.error });

            /* A missing row still costs a hash, so a wrong name and a wrong password
               take the same time to answer. Skipping the work for an unknown name
               would make the roster readable from the response time alone. */
            const row = got.row;
            const salt = row ? row.PasswordSalt : 'absent';
            const expect = row ? row.PasswordHash : hashPassword('no such account', 'absent');
            const ok = !!row && secretsMatch(hashPassword(password, salt), expect);
            if (!ok) return sendJSON(res, 401, { error: 'That name and password did not match' });
            /* A person marked inactive (Mark inactive on Classrooms & Staffing) can no longer
               sign in. Checked only AFTER the password matched, and answered with the same
               generic message, so a stranger cannot learn who used to work here. Their record
               is untouched; Reactivate lets them in again. A token issued before they were
               marked inactive simply runs out at its 12-hour limit. */
            if (String(row.Active) === '0') {
                console.log('[STAFF AUTH] sign-in refused for inactive staff #' + row.Id);
                return sendJSON(res, 401, { error: 'That name and password did not match' });
            }

            runSQL(`UPDATE Staff SET LastLoginDate=${esc(new Date().toISOString())}`
                + ` WHERE Id=${parseInt(row.Id, 10)}`);

            return sendJSON(res, 200, {
                token: signSession(row.Id),
                staffId: String(row.Id),
                name: String(row.Name || ''),
                // The page uses this to insist on a new password before anything else.
                mustChangePassword: String(row.MustChangePassword) === '1'
            });
        });
    }

    /* POST a new password for the signed-in staff member.

       Requires the current password even though the token already proves who they
       are, so a borrowed screen cannot be used to lock the owner out of their own
       account. The director route is separate: a reset goes back to the enrolment
       code rather than to a password the director chooses and knows. */
    if (req.method === 'POST' && url === '/api/staff-password') {
        /* Resolved from the session token ALONE, deliberately ignoring any shared
           password on the same request.

           resolveActor() lets the shared password win when a browser carries both,
           which is right for reading — that is the director at their own desk and
           they expect to see everything. It is wrong here. This endpoint is about
           one person's own password, and a browser that has ever been signed in to
           the portal keeps cofpadmin in local storage, so a member of staff setting
           their first password on the office computer was told to "sign in as a
           staff member first" while being signed in as exactly that. */
        const tokenStaffId = readSession(req.headers['x-staff-token']);
        if (!tokenStaffId) {
            return sendJSON(res, 401, { error: 'Sign in as a staff member first' });
        }
        const actor = { director: false, staffId: tokenStaffId };
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const current = String((d && d.current) || '');
            const next = String((d && d.next) || '');

            /* Length only. A rule demanding punctuation and digits pushes people to
               write the result on a sticky note, which is a worse outcome than a
               long simple phrase. Ten characters is the floor because the value it
               replaces is a first name plus a letter. */
            if (next.length < 10) {
                return sendJSON(res, 400, { error: 'Use at least 10 characters' });
            }

            const r = runSQLRows(
                `SELECT Id, ISNULL(Name,'') AS Name, ISNULL(LoginName,'') AS LoginName,
                        ISNULL(PasswordHash,'') AS PasswordHash,
                        ISNULL(PasswordSalt,'') AS PasswordSalt
                 FROM Staff WHERE Id=${parseInt(actor.staffId, 10)}`);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            const row = r.rows[0];
            if (!row) return sendJSON(res, 404, { error: 'Staff record not found' });

            if (!secretsMatch(hashPassword(current, row.PasswordSalt), row.PasswordHash)) {
                return sendJSON(res, 401, { error: 'That current password did not match' });
            }
            // Blocks setting it straight back to the value everyone can derive.
            if (next.trim().toLowerCase() === String(row.LoginName || '').trim().toLowerCase()) {
                return sendJSON(res, 400, {
                    error: 'That is your sign-in name, which your colleagues can guess. Pick something else.'
                });
            }

            const salt = newSalt();
            const w = runSQL(`UPDATE Staff SET PasswordHash=${esc(hashPassword(next, salt))},`
                + ` PasswordSalt=${esc(salt)}, MustChangePassword=0,`
                + ` PasswordSetDate=${esc(new Date().toISOString())}`
                + ` WHERE Id=${parseInt(actor.staffId, 10)}`);
            if (!w.ok) return sendJSON(res, 500, { error: w.error });
            return sendJSON(res, 200, { success: true });
        });
    }

    /* GET who the caller is, so a page can tell a staff member from the director
       without guessing. Deliberately thin: identity only, no record.

       IDENTITY COMES FROM THE PERSONAL TOKEN ONLY — never the shared password.
       Identity is a PERSON, and the shared centre password is not a person; letting
       it answer here is exactly what carried a browser "straight into" the staff
       dashboard with no sign-in, because the password sitting in sessionStorage
       silently reported as "director". So we read the token directly rather than
       through resolveActor (which honours the shared password as a fallback). No
       token -> 401 -> the page sends the visitor to /me to sign in as themselves.
       The shared password still authorises DATA endpoints as a rescue fallback; it
       just can no longer BE an identity. */
    if (req.method === 'GET' && url === '/api/staff-whoami') {
        const tokenId = readSession(req.headers['x-staff-token']);
        if (!tokenId) return sendJSON(res, 401, { error: 'Sign in first' });
        const r = runSQLRows(
            `SELECT Id, ISNULL(Name,'') AS Name, ISNULL(LoginName,'') AS LoginName,
                    ISNULL(CAST(MustChangePassword AS INT),1) AS MustChangePassword
             FROM Staff WHERE Id=${parseInt(tokenId, 10)}`);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const row = r.rows[0];
        if (!row) return sendJSON(res, 404, { error: 'Staff record not found' });
        return sendJSON(res, 200, {
            director: false,
            /* What the page keys the staff chooser off. An administrator signed in as
               themselves is still director:false — they have a name and their own record —
               but admin:true, so they keep the chooser and everyone else does not. */
            admin: isAdminLogin(row.LoginName),
            /* The IT tier (deploy/restart/sql + the Deploy widget). Clete only for now;
               a trained director can be added to IT_ADMIN_LOGINS later. Kept separate
               from admin so Megan and Sara get the whole-centre view without the power
               to ship code. */
            itAdmin: isITAdminLogin(row.LoginName),
            /* The Operations tier: Keyona, Paige, Tara (plus every admin, who is a
               superset). Reveals the Daily Operations cards without the centre-wide
               Administration/Compliance sections. Card visibility only — DATA access
               for roster/ISBE already rides on checkClassroomAuth for any signed-in
               staff, so this grants no new endpoints. */
            ops: isOpsLogin(row.LoginName),
            staffId: String(row.Id),
            name: String(row.Name || ''),
            loginName: String(row.LoginName || ''),
            mustChangePassword: String(row.MustChangePassword) === '1'
        });
    }

    /* POST reset a staff member back to their enrolment code. Director only.

       Resets to the derived code rather than to something the director invents, so
       nobody ends up knowing a colleague's standing password, and the reset lands
       the person back in the forced-change flow. */
    if (req.method === 'POST' && url === '/api/staff-password-reset') {
        if (!checkAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const staffId = parseInt((d && d.staffId) || 0, 10);
            if (!staffId) return sendJSON(res, 400, { error: 'Which staff member?' });
            const r = runSQLRows(
                `SELECT Id, ISNULL(Name,'') AS Name, ISNULL(LoginName,'') AS LoginName
                 FROM Staff WHERE Id=${staffId}`);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            const row = r.rows[0];
            if (!row) return sendJSON(res, 404, { error: 'Staff record not found' });
            const code = String(row.LoginName || '').trim() || enrolmentCode(row.Name);
            if (!code) return sendJSON(res, 400, { error: 'That record has no name to derive a code from' });
            const salt = newSalt();
            const w = runSQL(`UPDATE Staff SET LoginName=${esc(code)},`
                + ` PasswordHash=${esc(hashPassword(code, salt))}, PasswordSalt=${esc(salt)},`
                + ` MustChangePassword=1 WHERE Id=${staffId}`);
            if (!w.ok) return sendJSON(res, 500, { error: w.error });
            return sendJSON(res, 200, { success: true, loginName: code, password: code });
        });
    }

    // GET staff (internal - protected)
    // Ensure, seed-if-empty and select are separated by GO because the seed and
    // the select reference a table the first batch may have only just created;
    // SQL Server compiles a whole batch up front, so they cannot share one.
    /* POST mark a staff member active or inactive (centre admin only).
         { staffId, active: true|false, date: 'YYYY-MM-DD' }
       Inactive is the same soft state the staff cards' Remove uses (Active=0): the
       record and its qualification history stay, and it drops out of every active
       list, Standard 4 counts and the classroom pickers. The date is kept as the last
       day worked (InactiveDate), and cleared on reactivation. A person signed in as
       themselves cannot switch themselves off. */
    if (req.method === 'POST' && url === '/api/staff-active') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const id = parseInt(d && d.staffId, 10);
            if (!id) return sendJSON(res, 400, { error: 'Which staff member? (no staffId)' });
            const active = d.active === true || d.active === 1 || d.active === '1';
            const date = String(d.date || '').trim();
            if (!active && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                return sendJSON(res, 400, { error: 'A last day worked (YYYY-MM-DD) is required to mark someone inactive.' });
            }
            const actor = resolveActor(req);
            if (!active && actor && String(actor.staffId || '') === String(id)) {
                return sendJSON(res, 400, { error: 'You cannot mark yourself inactive. Ask another administrator.' });
            }
            const sql = staffEnsureSQL() + 'GO\n'
                + `UPDATE Staff SET Active=${active ? 1 : 0}, InactiveDate=${active ? 'NULL' : esc(date)}, UpdatedAt=GETDATE() WHERE Id=${id};\n`
                + `SELECT @@ROWCOUNT AS Updated;`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (r.sqlError) return sendJSON(res, 500, { error: 'The database refused this change: ' + r.sqlError });
            const m = String(r.data || '').match(/(\d+)\s*$/m);
            if (!m || parseInt(m[1], 10) === 0) return sendJSON(res, 404, { error: 'No staff record with id ' + id + '.' });
            console.log('[STAFF] ' + id + ' marked ' + (active ? 'active' : 'inactive as of ' + date));
            return sendJSON(res, 200, { success: true, active: active, date: active ? '' : date });
        });
        return;
    }

    if (req.method === 'GET' && url === '/api/staff') {
        /* Either caller may ask, and the answer is scoped to who they are: the
           director gets the roster, a staff member gets one row — their own.

           Scoping the existing endpoint rather than adding a personal one keeps a
           single definition of what a staff record is, and means the pages need no
           change: My Page reads an array either way, so for a staff member the
           chooser simply has nothing to choose. It also fails safe. A new endpoint
           would have left this one as it was, and this one is the one every page
           already calls. */
        const actor = requireActor(req, res);
        if (!actor) return;
        const select = ['Id'].concat(STAFF_COLUMNS.map(([c]) => c));
        /* JSON transport. Notes is the reason: the credential trail held there runs
           to several hundred characters per person, so the old read cut every one of
           them off at 256. That silently broke anything reading the tail of a note —
           including the PAS prefill, which scans Notes for "Pending: ECE, IT" to
           avoid ticking a credential that has not actually been awarded. */
        // Parsed to an integer and interpolated, so the scope cannot be widened by
        // anything a caller sends — the id comes from the signed token, not the URL.
        // admin as well as director, so Clete and Megan get the whole roster whether they
        // arrived by the shared password or signed in as themselves.
        /* ?includeInactive=1 lets an administrator see former staff too (the staff
           portal lists them so they can be reactivated). Every other caller keeps the
           active-only list it has always had. */
        const wantInactive = new URLSearchParams(req.url.split('?')[1] || '').get('includeInactive') === '1';
        const scope = (actor.director || actor.admin)
            ? (wantInactive ? '1=1' : 'ISNULL(Active,1)=1')
            : `Id=${parseInt(actor.staffId, 10)}`;
        const r = runSQLRows(
            `SELECT ${select.join(',')},ISNULL(CAST(Active AS INT),1) AS Active,ISNULL(InactiveDate,'') AS InactiveDate
             FROM Staff WHERE ${scope} ORDER BY Name`,
            staffEnsureSQL() + 'GO\n' + staffSeedSQL() + 'GO\n');
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        // Strings throughout, as the pages expect; null becomes '' rather than "null".
        const rows = r.rows.map(row => {
            const o = {};
            select.concat(['Active', 'InactiveDate']).forEach(k => {
                o[k] = row[k] === null || row[k] === undefined ? '' : String(row[k]);
            });
            return o;
        });
        return sendJSON(res, 200, rows);
    }

    // POST new staff member (internal - protected)
    if (req.method === 'POST' && url === '/api/staff') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            if (!String(d.name || '').trim()) return sendJSON(res, 400, { error: 'Name is required' });
            /* RoomNumber (int link) and Classroom (its derived text mirror) are set
               together from a parsed room id, not from client text — same rule as the
               UPDATE path — so the label can never drift from the room's real name.
               Everything else goes through the quoted esc() builder. */
            const colList = STAFF_COLUMNS
                .filter(([, key]) => !STAFF_ROOM_LINK_KEYS.has(key) && !STAFF_ROOM_MIRROR_KEYS.has(key));
            const cols = colList.map(([c]) => c);
            const vals = colList.map(([, key]) => esc(d[key]));
            // Each supplied room link adds its int column + derived name mirror.
            STAFF_ROOM_LINKS.forEach(link => {
                const rn = parseInt(d[link.payloadKey], 10);
                if (!isNaN(rn)) {
                    cols.push(link.linkCol, link.mirrorCol);
                    vals.push(String(rn), `(SELECT Room FROM dimClassrooms WHERE RoomNumber=${rn})`);
                }
            });
            const sql = staffEnsureSQL() + 'GO\n'
                + `INSERT INTO Staff (${cols.join(',')}) VALUES (${vals.join(',')});SELECT SCOPE_IDENTITY() AS Id`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // PUT update staff member. The director may edit anyone; a staff member may
    // edit their own record, and only the fields listed in STAFF_SELF_EDITABLE.
    if (req.method === 'PUT' && url.startsWith('/api/staff/')) {
        const actor = requireActor(req, res);
        if (!actor) return;
        const id = parseInt(url.split('/')[3]);
        if (!id) return sendJSON(res, 400, { error: 'Staff id required' });
        if (!actorMayTouch(actor, id)) {
            return sendJSON(res, 403, { error: 'You can only change your own record' });
        }
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            // Only update the fields actually supplied, so a partial save (for
            // example marking a record reviewed) cannot blank the rest.
            const supplied = STAFF_COLUMNS.filter(([, key]) => d[key] !== undefined);

            /* Refuse the whole request rather than quietly dropping the fields a
               staff member may not set. A partial save that silently ignores half
               of what was sent looks like it worked and is worse than an error. */
            if (!actor.director && !actor.admin) {
                const refused = supplied
                    .filter(([, key]) => !STAFF_SELF_EDITABLE.has(key))
                    .map(([, key]) => key);
                if (refused.length) {
                    return sendJSON(res, 403, {
                        error: 'Only the director can change: ' + refused.join(', ')
                    });
                }
            }

            /* Build the SET list. RoomNumber (the room link) and Classroom (its text
               mirror) are handled together and specially: whenever a roomNumber is
               supplied, the server DERIVES Classroom from dimClassrooms so the label
               can never drift from the room's real name, and a client-sent classroom
               string is ignored. Everything else goes through the quoted esc() path. */
            const sets = supplied
                .filter(([, key]) => !STAFF_ROOM_LINK_KEYS.has(key) && !STAFF_ROOM_MIRROR_KEYS.has(key))
                .map(([c, key]) => `${c}=${esc(d[key])}`);
            // Each room link (primary + secondary) sets its own link col and derived mirror.
            STAFF_ROOM_LINKS.forEach(link => {
                if (d[link.payloadKey] !== undefined) {
                    staffRoomSetSql(d[link.payloadKey], link).forEach(frag => sets.push(frag));
                }
            });
            if (!sets.length) return sendJSON(res, 400, { error: 'Nothing to update' });

            /* A staff member editing their own qualifications puts the record back
               to unreviewed. These figures feed the ExceleRate proportions and the
               PAS worksheets, and the record has carried ReviewedBy/ReviewedDate
               since the seed data was machine-extracted precisely so a human
               confirms before it backs a compliance claim. Self-reported data has
               the same standing, so it re-enters the same queue. */
            /* An administrator editing a record is the office maintaining it, so it stays
               reviewed. Anyone else editing their own is self-reported and re-enters the
               queue, which is the whole point of the field. */
            if (!actor.director && !actor.admin) {
                sets.push('ReviewedBy=NULL', 'ReviewedDate=NULL');
            }

            /* Changing this person's room needs no second write. The room's teacher
               caption is read from these very links (roomTeacherCaptions), so moving
               someone between rooms updates both rooms the moment this UPDATE lands.
               There used to be a sync statement here rebuilding every room's stored
               caption; it existed only to keep a duplicate honest, and the duplicate
               is gone. */
            const sql = staffEnsureSQL() + 'GO\n'
                + `UPDATE Staff SET ${sets.join(',')},UpdatedAt=GETDATE() WHERE Id=${id}`;

            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            /* A rejected value takes the whole UPDATE with it, so reporting success here
               would tell someone their qualifications were saved when nothing was. */
            if (r.sqlError) {
                return sendJSON(res, 500, {
                    error: 'The database refused this change, so nothing was saved: ' + r.sqlError
                });
            }
            sendJSON(res, 200, { success: true, reviewCleared: !actor.director });
        });
        return;
    }

    // DELETE staff member (internal - protected)
    // Soft delete: qualification history is compliance evidence, so the row stays
    // and is simply excluded from the active list.
    if (req.method === 'DELETE' && url.startsWith('/api/staff/')) {
        if (!checkAuth(req, res)) return;
        const id = parseInt(url.split('/')[3]);
        if (!id) return sendJSON(res, 400, { error: 'Staff id required' });
        const sql = staffEnsureSQL() + 'GO\n' + `UPDATE Staff SET Active=0,UpdatedAt=GETDATE() WHERE Id=${id}`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        return sendJSON(res, 200, { success: true });
    }

    /* ── Document library ──
       Indexes the monitoring evidence folder for a program and year, grouped by
       item number so folder renames do not matter. Nothing is copied or moved. */
        /* Reverse proxy for the document server.

       OnlyOffice listens on localhost, so the server can reach it but a browser
       on someone's laptop cannot. Rather than exposing another port to the
       internet, its own paths are mounted on this site: the editor script loads
       from childrenofpromisedaycare.com and the document server stays private.

       These prefixes are OnlyOffice's, taken from the paths its editor requests.
       They are mounted at the root because the editor asks for absolute paths —
       proxying under /office/ instead would mean rewriting every URL inside its
       JavaScript, which is brittle. None of these collide with our own routes;
       ours are all under /api/, /staff/, /pas/ or /public/. */
    if (ONLYOFFICE_ON && isOfficePath(url)) {
        const target = new URL(ONLYOFFICE_URL);
        const lib = target.protocol === 'https:' ? https : http;
        const headers = Object.assign({}, req.headers);

        /* Keep the ORIGINAL Host and pass the usual forwarding headers.

           Rewriting Host to localhost:8080 seemed tidier, but the document server
           builds absolute URLs from whatever Host it sees and hands them to the
           browser. That produced
               http://localhost:8080/cache/files/data/.../Editor.bin
           which a laptop cannot reach — the editor loaded and then failed with a
           connection error rather than an HTTP status.

           With the public host preserved, it builds URLs on this site, which come
           back through this proxy. */
        headers['x-forwarded-host'] = req.headers.host || '';
        headers['x-forwarded-proto'] = 'https';
        headers['x-forwarded-for'] = (req.socket && req.socket.remoteAddress) || '';
        delete headers['accept-encoding'];   // no need to re-encode on the way through

        /* Forward the path UNTOUCHED, version prefix included.

           An earlier version stripped the /9.4.0-<hash>/ prefix, because with
           nginx dead only docservice was answering and it serves /web-apps/...
           without the prefix. Once nginx was running that became actively wrong:
           the prefix is nginx's OWN cache-busting scheme, and it redirects
           unversioned paths back to versioned ones. Stripping therefore produced
           a redirect loop, which surfaced as the editor's service worker failing
           with net::ERR_FAILED on its asset JSON files.

           nginx understands the prefix. Leave it alone. */
        const upstreamPath = req.url;

        const upstream = lib.request({
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            method: req.method,
            path: upstreamPath,
            headers: headers,
            rejectUnauthorized: false        // a local instance may use a self-signed cert
        }, up => {
            res.writeHead(up.statusCode, up.headers);
            up.pipe(res);
        });
        upstream.on('error', e => {
            console.error('[OFFICE PROXY] ' + req.method + ' ' + url + ' -> ' + e.message);
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'text/plain' });
                res.end('The document editor is not reachable');
            } else { res.destroy(); }
        });
        req.pipe(upstream);
        return;
    }

    /* Cheapest possible authenticated endpoint. The styled sign-in page uses it to
       ask "is this password correct?" instead of comparing against a copy held in
       the page — which is what let the password end up in the source in the first
       place. Returns 200 when accepted, 401 when not, and nothing sensitive. */
    if (req.method === 'GET' && url === '/api/whoami') {
        if (!checkAuth(req, res)) return;
        return sendJSON(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.startsWith('/api/doc-index')) {
        // The document library is compliance / child evidence, the same tier as the ISBE
        // roster and the child forms. It belongs behind checkClassroomAuth (admin OR
        // classroom password OR any signed-in staff token), NOT checkAuth (centre-admin
        // only). Under checkAuth a signed-in teacher got 401 and the page showed
        // 'Unexpected token U, "Unauthorized" is not valid JSON'.
        if (!checkClassroomAuth(req, res)) return;
        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        const program = qs.get('program') === 'PFA' ? 'Preschool for All' : 'Birth to Three';
        /* A visit folder is named for ONE calendar year. Callers sometimes hold a school
           year instead, and "2025-2026" with the punctuation stripped becomes "20252026",
           which builds a folder name that cannot exist and reports the whole library as
           missing. The visit falls in the second half of a school year, so the LAST four
           digits are the right ones: 2025-2026 is the 2026 visit. */
        const digits = (qs.get('year') || '').replace(/[^0-9]/g, '');
        const year = (digits.length > 4 ? digits.slice(-4) : digits) || '2026';
        /* PFA no longer keeps a folder per visit year. There is one living folder,
           "PFA Monitoring Visit" (no year), kept current by hand — the office updates
           each item's form in place and files new evidence there year to year. The
           old "PFA Monitoring Visit 2025" stays as last cycle's archive. So for PFA we
           resolve to the unversioned folder when it exists, falling back to the
           year-named one only if the rename has not happened on this machine. */
        /* BOTH programmes now keep ONE living folder, no year — the office maintains the
           latest version of every item in place rather than copying the whole folder
           forward each year and re-editing file by file. The living names are
           "PFA Monitoring Visit" and "PI Monitoring Visit". On a machine where that
           rename has not been made yet there is only a year-named folder
           ("PFA Monitoring Visit 2026", "2026 PI Monitoring Visit"); in that case we
           resolve to the NEWEST matching folder so the library works either way and
           follows the latest visit automatically. An explicit ?folder= still wins. */
        const LIVING = { 'Preschool for All': 'PFA Monitoring Visit', 'Birth to Three': 'PI Monitoring Visit' };
        let folder = qs.get('folder') || LIVING[program];
        const DR = findDocRoot();
        if (DR && !fs.existsSync(path.join(DR, program, folder))) {
            const newest = newestVisitFolder(DR, program);
            if (newest) folder = newest;
        }
        const idx = indexYearFolder(program, folder);

        // Checked-out state, so the list can show what has left the cabinet.
        const meta = {};
        const m = runSQL(docMetaEnsureSQL() + 'GO\n'
            + `SELECT ${txCol('RelPath')},${txCol('CheckedOutBy')},${txCol('CheckedOutDate')},${txCol('DueBackDate')},${txCol('Notes')} FROM DocumentMeta WHERE ISNULL(CheckedOutBy,'') <> '' OR ISNULL(Notes,'') <> ''`);
        if (m.ok) {
            m.data.trim().split('\n').filter(l => l.includes('|')).forEach(l => {
                const v = l.split('|').map(x => txDecode(x.trim()));
                if (v[0]) meta[v[0]] = { checkedOutBy: v[1], checkedOutDate: v[2], dueBack: v[3], notes: v[4] };
            });
        }
        return sendJSON(res, 200, {
            root: findDocRoot(), program, year, folder,
            // Reported so a wrong path is diagnosable from the page itself.
            rootCandidates: findDocRoot() ? undefined : DOC_ROOT_CANDIDATES.slice(0, 12),
            siblings: idx.siblings, noRoot: idx.noRoot,
            missing: idx.missing, items: idx.items,
            childFolder: idx.childFolder || null,
            childFileCount: (idx.childFiles || []).length,
            /* The files themselves, not just how many. documents.html has always told
               people to open per-child evidence "from the child's row on the roster",
               but the roster had no way to know what was in this folder. Sent in full
               so the roster can match a file to a child without a request per child;
               the folder holds tens of files, not thousands. */
            childFiles: idx.childFiles || [],
            staleCount: Object.values(idx.items).reduce((n, i) =>
                n + i.files.filter(f => f.stale).length, 0)
                + (idx.childFiles || []).filter(f => f.stale).length,
            meta
        });
    }

    /* Browses the INCCRA – SSWG grant folder one directory at a time (a plain file
       explorer), so every archived round stays reachable. ?path= is a sub-path inside
       the grant folder; omitted means the grant root. Files open and edit through
       /api/doc-file and office.html exactly as the rest of the library does. */
    if (req.method === 'GET' && url.startsWith('/api/grant-folder')) {
        // Document-library tier, NOT centre-admin: the grant files open through
        // /api/doc-file, which is checkClassroomAuth (admin OR classroom password OR any
        // signed-in staff token). The folder LISTING was left on checkAuth, so a staff
        // member who could open a file still got 401 listing the folder, and the page
        // showed 'Unexpected token U, "Unauthorized" is not valid JSON'. Same fix the
        // doc-file endpoint already took: match the tier of the files it lists.
        if (!checkClassroomAuth(req, res)) return;
        const sub = new URLSearchParams(req.url.split('?')[1] || '').get('path') || '';
        return sendJSON(res, 200, browseGrantFolder(sub));
    }

    /* Adds a file to a folder INSIDE the grant folder. ?path= is the sub-path, confined
       by resolveGrantPath so nothing can be written outside INCCRA - SSWG.

       Same tier and same rules as /api/doc-upload (centre admin; allowed types; 40 MB;
       NEVER overwrites — a taken name gets a dated suffix and both files survive). Grant
       paperwork is submitted evidence, so a mistaken upload is undone by deleting the new
       copy, not by recovering one that was replaced. One file per request; the page
       sends several as several requests. */
    if (req.method === 'POST' && url.startsWith('/api/grant-upload')) {
        if (!checkAuth(req, res)) return;
        const sub = new URLSearchParams(req.url.split('?')[1] || '').get('path') || '';
        const r = resolveGrantPath(sub);
        if (r.error || !fs.existsSync(r.full) || !fs.statSync(r.full).isDirectory()) {
            return sendJSON(res, 400, { error: 'That folder is not in the grant library' });
        }
        const folder = r.full;

        const MAX = 40 * 1024 * 1024;
        let body = [], size = 0, aborted = false;
        req.on('data', chunk => {
            if (aborted) return;
            size += chunk.length;
            if (size > MAX) {
                aborted = true;
                sendJSON(res, 413, { error: 'File is larger than 40 MB' });
                req.destroy();
                return;
            }
            body.push(chunk);
        });
        req.on('end', () => {
            if (aborted) return;
            const ct = req.headers['content-type'] || '';
            const boundary = ct.split('boundary=')[1];
            if (!boundary) return sendJSON(res, 400, { error: 'Not a file upload' });

            const parts = Buffer.concat(body).toString('binary').split('--' + boundary);
            for (const part of parts) {
                if (!part.includes('filename=')) continue;
                const m = part.match(/filename="([^"]*)"/);
                if (!m || !m[1]) continue;

                let safe = path.basename(m[1].replace(/\0/g, ''))
                    .replace(/[\\/:*?"<>|]/g, '_')
                    .replace(/^\.+/, '')
                    .trim();
                if (!safe) safe = 'upload';

                const ext = path.extname(safe).toLowerCase();
                const ALLOWED = ['.pdf', '.png', '.jpg', '.jpeg', '.docx', '.xlsx', '.doc', '.xls', '.txt', '.csv'];
                if (!ALLOWED.includes(ext)) {
                    return sendJSON(res, 400, { error: 'That file type is not accepted (' + (ext || 'no extension') + ')' });
                }

                const headerEnd = part.indexOf('\r\n\r\n');
                if (headerEnd < 0) continue;
                const data = Buffer.from(part.slice(headerEnd + 4, part.lastIndexOf('\r\n')), 'binary');
                if (!data.length) return sendJSON(res, 400, { error: 'That file was empty' });

                let target = path.join(folder, safe);
                if (fs.existsSync(target)) {
                    const stem = path.basename(safe, ext);
                    const stamp = new Date().toISOString().slice(0, 10);
                    let n = 1;
                    do {
                        target = path.join(folder, stem + ' (' + stamp + (n > 1 ? ' ' + n : '') + ')' + ext);
                        n++;
                    } while (fs.existsSync(target) && n < 50);
                    if (fs.existsSync(target)) return sendJSON(res, 409, { error: 'Too many copies of that name already exist' });
                }

                try {
                    fs.writeFileSync(target, data);
                } catch (e) {
                    console.error('[GRANT UPLOAD]', e.message);
                    return sendJSON(res, 500, { error: 'Could not save the file' });
                }
                invalidateDocCache();
                console.log('[GRANT UPLOAD] ' + data.length + ' bytes -> ' + path.relative(r.base, target).replace(/\\/g, '/'));
                return sendJSON(res, 200, {
                    success: true, name: path.basename(target), bytes: data.length,
                    renamed: path.basename(target) !== safe
                });
            }
            sendJSON(res, 400, { error: 'No file found in the upload' });
        });
        return;
    }

    /* Creates a sub-folder inside the grant folder (e.g. the next submission round).
       Body: { path: <parent sub-path>, name: <new folder name> }. The name is VALIDATED,
       not silently rewritten — a folder called "Round 3 / Draft" should be refused, not
       quietly become something else. Existing folders are never touched (409). */
    if (req.method === 'POST' && url === '/api/grant-mkdir') {
        if (!checkAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err || !d) return sendJSON(res, 400, { error: 'Bad request' });
            const name = String(d.name == null ? '' : d.name).trim();
            if (!name) return sendJSON(res, 400, { error: 'Give the folder a name' });
            if (name.length > 120) return sendJSON(res, 400, { error: 'That name is too long (120 characters max)' });
            if (/[\\/:*?"<>|\0]/.test(name) || /^\.+$/.test(name) || /[. ]$/.test(name)) {
                return sendJSON(res, 400, { error: 'A folder name cannot contain  \\ / : * ? " < > |  or end in a dot or space' });
            }
            if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) {
                return sendJSON(res, 400, { error: 'Windows does not allow that folder name' });
            }
            const parent = resolveGrantPath(d.path || '');
            if (parent.error || !fs.existsSync(parent.full) || !fs.statSync(parent.full).isDirectory()) {
                return sendJSON(res, 400, { error: 'The parent folder is not in the grant library' });
            }
            const target = path.join(parent.full, name);
            // Re-check containment on the final path, not just the parent.
            const chk = resolveGrantPath(path.relative(parent.base, target));
            if (chk.error) return sendJSON(res, 400, { error: 'Invalid folder name' });
            if (fs.existsSync(target)) return sendJSON(res, 409, { error: 'A folder or file named "' + name + '" already exists here' });
            try {
                fs.mkdirSync(target);   // not recursive: the parent must already exist
            } catch (e) {
                console.error('[GRANT MKDIR]', e.message);
                return sendJSON(res, 500, { error: 'Could not create the folder' });
            }
            invalidateDocCache();
            const sub = path.relative(parent.base, target).replace(/\\/g, '/');
            console.log('[GRANT MKDIR] ' + sub);
            sendJSON(res, 200, { success: true, name, sub });
        });
    }

    /* Is Office editing available, and can this file be edited?
       The page asks before offering an Edit button, so a server without
       OnlyOffice simply never shows one. */
    if (req.method === 'GET' && url === '/api/office-status') {
        // Document-library tier (same as /api/doc-file and /api/grant-folder): any
        // signed-in staff member may see whether the editor is available.
        if (!checkClassroomAuth(req, res)) return;
        return sendJSON(res, 200, {
            enabled: ONLYOFFICE_ON,
            editable: Object.keys(OFFICE_EDITABLE),
            viewable: Object.keys(OFFICE_VIEWABLE),
            reason: ONLYOFFICE_ON ? null
                : 'COFP_ONLYOFFICE_URL and COFP_ONLYOFFICE_SECRET are not set on the server'
        });
    }

    /* Editor configuration for one document.

       Returns what the browser hands to OnlyOffice's script: where to fetch the
       file, where to send it back, and a signature over the whole config so the
       document server will not act on a config we did not produce. */
    if (req.method === 'GET' && url === '/api/office-config') {
        // Document-library tier (same as /api/doc-file): a signed-in staff member who can
        // open a grant document may also open it in the editor.
        if (!checkClassroomAuth(req, res)) return;
        if (!ONLYOFFICE_ON) return sendJSON(res, 501, { error: 'Office editing is not configured on this server' });

        const rel = new URLSearchParams(req.url.split('?')[1] || '').get('path');
        const full = resolveDocPath(rel);
        if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
            return sendJSON(res, 404, { error: 'Not found' });
        }
        const ext = path.extname(full).toLowerCase();
        const docType = OFFICE_EDITABLE[ext] || OFFICE_VIEWABLE[ext];
        if (!docType) return sendJSON(res, 400, { error: 'That file type cannot be opened in the editor' });

        const key = officeIssueKey(rel);
        const stat = fs.statSync(full);
        /* OnlyOffice caches by document key, so it must change whenever the file
           changes — otherwise staff reopen a stale copy from its cache. Size and
           modified time give a key that moves with the content. */
        const docKey = crypto.createHash('sha1')
            .update(rel + '|' + stat.size + '|' + stat.mtimeMs).digest('hex').slice(0, 20);

        /* Where OnlyOffice should fetch from and post back to. Prefer an explicit
           COFP_SELF_URL — usually http://localhost — so the document server never
           has to leave the machine to read a file that is already on it. */
        const base = SELF_URL || ('https://' + (req.headers.host || 'childrenofpromisedaycare.com'));
        const config = {
            document: {
                fileType: ext.slice(1),
                key: docKey,
                title: path.basename(full),
                url: base + '/api/office-file?key=' + key,
                permissions: { edit: !!OFFICE_EDITABLE[ext], download: true, print: true }
            },
            documentType: docType,
            editorConfig: {
                // Saves land back in the library through this callback.
                callbackUrl: base + '/api/office-callback?key=' + key,
                lang: 'en-US',
                mode: OFFICE_EDITABLE[ext] ? 'edit' : 'view',
                user: { id: 'staff', name: 'Children of Promise staff' },
                customization: { forcesave: true, autosave: true, compactHeader: false }
            }
        };
        config.token = officeJwt(config);
        /* The browser loads the editor from THIS site, through the proxy above —
           an empty base means same-origin. The document server itself stays on
           localhost with no public port. COFP_ONLYOFFICE_PUBLIC overrides this if
           OnlyOffice is ever given its own hostname. */
        return sendJSON(res, 200, {
            url: process.env.COFP_ONLYOFFICE_PUBLIC || '',
            proxied: !process.env.COFP_ONLYOFFICE_PUBLIC,
            config: config
        });
    }

    /* The document server fetching a file. Authenticated by a one-time key
       rather than staff credentials, and scoped to the single file that key was
       issued for — so a leaked key cannot be used to browse the library. */
    if (req.method === 'GET' && url === '/api/office-file') {
        if (!ONLYOFFICE_ON) { res.writeHead(404); return res.end('Not found'); }
        const key = new URLSearchParams(req.url.split('?')[1] || '').get('key');
        const rel = officeResolveKey(key);
        if (!rel) { res.writeHead(403); return res.end('Forbidden'); }
        const full = resolveDocPath(rel);
        if (!full || !fs.existsSync(full)) { res.writeHead(404); return res.end('Not found'); }
        let buf;
        try { buf = fs.readFileSync(full); }
        catch (e) { res.writeHead(500); return res.end('Could not read'); }
        res.writeHead(200, {
            'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
            'Content-Length': buf.length
        });
        return res.end(buf);
    }

    /* OnlyOffice reporting the outcome of an editing session.

       status 2 (ready to save) and 6 (force-save) carry a URL to the edited
       file, which we fetch and write back into the library. Anything else is
       informational.

       The previous version is kept alongside rather than replaced: this is
       compliance evidence, and an editing mistake must be recoverable. */
    if (req.method === 'POST' && url.startsWith('/api/office-callback')) {
        if (!ONLYOFFICE_ON) { res.writeHead(404); return res.end('Not found'); }
        const key = new URLSearchParams(req.url.split('?')[1] || '').get('key');
        const rel = officeResolveKey(key);
        if (!rel) return sendJSON(res, 403, { error: 1 });

        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 200, { error: 1 });

            // Reject anything not signed with the shared secret.
            if (d.token && !officeJwtVerify(d.token)) {
                console.warn('[OFFICE] callback with a bad signature, ignored');
                return sendJSON(res, 200, { error: 1 });
            }
            const status = Number(d.status);
            if (status !== 2 && status !== 6) return sendJSON(res, 200, { error: 0 });
            if (!d.url) return sendJSON(res, 200, { error: 0 });

            const full = resolveDocPath(rel);
            if (!full) return sendJSON(res, 200, { error: 1 });

            // Fetch the edited file from the document server and write it back.
            const lib = d.url.startsWith('https:') ? https : http;
            lib.get(d.url, r2 => {
                if (r2.statusCode !== 200) {
                    console.error('[OFFICE] could not fetch the edited file: HTTP ' + r2.statusCode);
                    r2.resume();
                    return sendJSON(res, 200, { error: 1 });
                }
                const chunks = [];
                r2.on('data', c => chunks.push(c));
                r2.on('end', () => {
                    const data = Buffer.concat(chunks);
                    if (!data.length) return sendJSON(res, 200, { error: 1 });
                    try {
                        /* Keep the version being replaced, dated. Nothing overwrites
                           compliance evidence irrecoverably.

                           WHERE it is kept depends on the folder. Inside a monitoring visit
                           folder the copy goes to that folder's _Archive, not beside the
                           file: the indexer lists every file in an item folder, so a copy
                           left beside it appeared on the compliance card as a second
                           document and went into the SharePoint export — one more
                           "(before …)" file per save, in exactly the folders that are meant
                           to hold only what the monitor needs. Everywhere else (child
                           folders, staff files) it stays beside the file, as before. */
                        if (fs.existsSync(full)) {
                            const ext = path.extname(full);
                            const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
                            const plan = isMonitoringRel(rel) ? archiveTargetFor(rel) : { error: 'n/a' };
                            const archiveDir = plan.error ? null : resolveDocPath(plan.archiveRel);
                            if (archiveDir) {
                                fs.mkdirSync(archiveDir, { recursive: true });
                                const base = path.basename(full, ext);
                                fs.copyFileSync(full, path.join(archiveDir, base + ' (before ' + stamp + ')' + ext));
                            } else {
                                const stem = full.slice(0, -ext.length);
                                fs.copyFileSync(full, stem + ' (before ' + stamp + ')' + ext);
                            }
                        }
                        fs.writeFileSync(full, data);
                        invalidateDocCache();   // document edited in place — refresh the scan cache
                        console.log('[OFFICE] saved ' + data.length + ' bytes -> ' + rel);
                        return sendJSON(res, 200, { error: 0 });
                    } catch (e) {
                        console.error('[OFFICE] save failed: ' + e.message);
                        return sendJSON(res, 200, { error: 1 });
                    }
                });
            }).on('error', e => {
                console.error('[OFFICE] fetch failed: ' + e.message);
                return sendJSON(res, 200, { error: 1 });
            });
        });
    }

    /* Upload evidence for ONE evidence-type of ONE compliance item, from the card.

       POST /api/picc-evidence-upload?item=CB1&type=sign-in-sheets&program=PI
       (multipart file body).

       The compliance card lists each required evidence TYPE and lets the office
       upload a file for it, turning that type blue once it is on file. Unlike
       /api/doc-upload, the caller does NOT pass a destination folder: this resolves
       it from the item itself, so a card can file evidence even for an item that has
       no dedicated subfolder yet (CB1, PI3, …). Destination order:
         1. the item's existing evidence subfolder, if the index shows one;
         2. otherwise loose in the living visit folder (the same place
            /api/monitoring-signed-form files, where the indexer attributes loose
            files to an item by filename prefix).
       The saved filename carries BOTH the item prefix (so the indexer files it under
       the right item) AND a "[type-code]" tag (so the card can tell WHICH evidence
       type it satisfies and turn just that line blue):
            "CB1 [sign-in-sheets] - <original name>.pdf"
       Never overwrites — a name clash gets a dated suffix, same as doc-upload. */
    if (req.method === 'POST' && url.startsWith('/api/picc-evidence-upload')) {
        if (!checkAuth(req, res)) return;
        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        const itemRaw = String(qs.get('item') || '').trim();
        const typeCode = String(qs.get('type') || '').trim().toLowerCase()
            .replace(/[^a-z0-9-]/g, '');
        const program = qs.get('program') === 'PFA' ? 'PFA' : 'PI';
        if (!itemRaw) return sendJSON(res, 400, { error: 'Which compliance item?' });
        if (!typeCode) return sendJSON(res, 400, { error: 'Which evidence type?' });

        const DR = findDocRoot();
        if (!DR) return sendJSON(res, 400, { error: 'The document library is not reachable from the server.' });
        const programFolder = program === 'PFA' ? 'Preschool for All' : 'Birth to Three';
        const visitFolderName = newestVisitFolder(DR, programFolder);
        if (!visitFolderName) {
            return sendJSON(res, 400, { error: 'No monitoring visit folder found for ' + program + '.' });
        }
        const visitPath = path.join(DR, programFolder, visitFolderName);

        /* Prefer the item's own subfolder when one already exists (so evidence stays
           grouped the way the monitor's SharePoint groups it); else file loose in the
           visit folder. The index already knows the item's folder paths. */
        let destFolder = visitPath;
        try {
            const idx = indexYearFolder(programFolder, visitFolderName);
            /* A card that spans several folders (PI8 = PI8.A + PI8.B) sends ?sub= naming the
               one this line files into. Restricted to an item-number shape; it only ever
               selects among folders the index already holds. */
            const subRaw = String(qs.get('sub') || '').trim();
            const lookupKey = /^[A-Za-z]+\d+\.[A-Z]$/.test(subRaw) ? subRaw : itemRaw;
            const entry = idx && idx.items && (idx.items[lookupKey] || idx.items[itemRaw]);
            if (entry && Array.isArray(entry.folderPaths) && entry.folderPaths.length) {
                const abs = path.join(DR, entry.folderPaths[0]);
                if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) destFolder = abs;
            }
        } catch (e) { /* fall back to the visit folder */ }

        // The filename prefix the indexer attributes by: "Item N" for PFA, "PI N"/"CB N"
        // for PI/CB. The item key the client sends already carries that shape
        // (Item1 / CB1 / PI5), so docItemNumberFromFile will read it straight back.
        const prefix = itemRaw.replace(/[\\/:*?"<>|]/g, '_');

        const MAX = 40 * 1024 * 1024;
        let body = [], size = 0, aborted = false;
        req.on('data', chunk => {
            if (aborted) return;
            size += chunk.length;
            if (size > MAX) {
                aborted = true;
                sendJSON(res, 413, { error: 'File is larger than 40 MB' });
                req.destroy();
                return;
            }
            body.push(chunk);
        });
        req.on('end', () => {
            if (aborted) return;
            const ct = req.headers['content-type'] || '';
            const boundary = ct.split('boundary=')[1];
            if (!boundary) return sendJSON(res, 400, { error: 'Not a file upload' });
            const parts = Buffer.concat(body).toString('binary').split('--' + boundary);
            for (const part of parts) {
                if (!part.includes('filename=')) continue;
                const m = part.match(/filename="([^"]*)"/);
                if (!m || !m[1]) continue;
                /* The body was split as 'binary' (one char per byte), so a UTF-8 file name
                   arrives byte-by-byte: "CB3.A — …" became "CB3.A â€” …". Decode the
                   name's bytes as UTF-8 so it is saved as typed. */
                const rawName = Buffer.from(m[1], 'binary').toString('utf8');
                let safe = path.basename(rawName.replace(/\0/g, ''))
                    .replace(/[\\/:*?"<>|]/g, '_')
                    .replace(/^\.+/, '')
                    .trim();
                if (!safe) safe = 'upload';
                const ext = path.extname(safe).toLowerCase();
                const ALLOWED = ['.pdf', '.png', '.jpg', '.jpeg', '.docx', '.xlsx', '.doc', '.xls', '.txt'];
                if (!ALLOWED.includes(ext)) {
                    return sendJSON(res, 400, { error: 'That file type is not accepted (' + (ext || 'no extension') + ')' });
                }
                const headerEnd = part.indexOf('\r\n\r\n');
                if (headerEnd < 0) continue;
                const data = Buffer.from(part.slice(headerEnd + 4, part.lastIndexOf('\r\n')), 'binary');
                if (!data.length) return sendJSON(res, 400, { error: 'That file was empty' });

                // Tag the filename with the item prefix and the evidence-type code.
                const stem = path.basename(safe, ext);
                const tagged = prefix + ' [' + typeCode + '] - ' + stem + ext;
                let target = path.join(destFolder, tagged);
                if (fs.existsSync(target)) {
                    const stamp = new Date().toISOString().slice(0, 10);
                    let n = 1;
                    do {
                        target = path.join(destFolder,
                            prefix + ' [' + typeCode + '] - ' + stem + ' (' + stamp + (n > 1 ? ' ' + n : '') + ')' + ext);
                        n++;
                    } while (fs.existsSync(target) && n < 50);
                }
                try {
                    fs.writeFileSync(target, data);
                } catch (e) {
                    console.error('[PICC EVIDENCE UPLOAD]', e.message);
                    return sendJSON(res, 500, { error: 'Could not save the file' });
                }
                invalidateDocCache();
                const rel = path.relative(DR, target).replace(/\\/g, '/');
                console.log('[PICC EVIDENCE] ' + itemRaw + ' [' + typeCode + '] ' + data.length + ' bytes -> ' + rel);
                return sendJSON(res, 200, {
                    success: true, name: path.basename(target), relPath: rel, bytes: data.length,
                    item: itemRaw, type: typeCode
                });
            }
            sendJSON(res, 400, { error: 'No file found in the upload' });
        });
        return;
    }

    /* Checks a document IN — the other half of check-out.

       Takes a file from the browser and writes it into an item's evidence folder
       in the library, so a signed or scanned page gets back into the system
       without SharePoint. ?folder= is the item folder's path relative to
       DOC_ROOT, confined by resolveDocPath like everything else.

       Never overwrites. Compliance evidence must not be silently replaced — if a
       name is taken, the new file gets a dated suffix and both survive, so a
       mistaken upload can be undone by deleting rather than by recovering
       something that is already gone. */
    if (req.method === 'POST' && url.startsWith('/api/doc-upload')) {
        if (!checkAuth(req, res)) return;
        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        const folderRel = qs.get('folder') || '';
        const folder = resolveDocPath(folderRel);
        if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
            return sendJSON(res, 400, { error: 'That folder is not in the library' });
        }

        const MAX = 40 * 1024 * 1024;   // a scanned multi-page PDF, generously
        let body = [], size = 0, aborted = false;
        req.on('data', chunk => {
            if (aborted) return;
            size += chunk.length;
            if (size > MAX) {
                aborted = true;
                sendJSON(res, 413, { error: 'File is larger than 40 MB' });
                req.destroy();
                return;
            }
            body.push(chunk);
        });
        req.on('end', () => {
            if (aborted) return;
            const ct = req.headers['content-type'] || '';
            const boundary = ct.split('boundary=')[1];
            if (!boundary) return sendJSON(res, 400, { error: 'Not a file upload' });

            const parts = Buffer.concat(body).toString('binary').split('--' + boundary);
            for (const part of parts) {
                if (!part.includes('filename=')) continue;
                const m = part.match(/filename="([^"]*)"/);
                if (!m || !m[1]) continue;

                /* Keep the name staff recognise, but strip anything that could
                   escape the folder: directory separators, traversal, null bytes
                   and leading dots. */
                let safe = path.basename(m[1].replace(/\0/g, ''))
                    .replace(/[\\/:*?"<>|]/g, '_')
                    .replace(/^\.+/, '')
                    .trim();
                if (!safe) safe = 'upload';

                const ext = path.extname(safe).toLowerCase();
                const ALLOWED = ['.pdf', '.png', '.jpg', '.jpeg', '.docx', '.xlsx', '.doc', '.xls', '.txt'];
                if (!ALLOWED.includes(ext)) {
                    return sendJSON(res, 400, { error: 'That file type is not accepted (' + (ext || 'no extension') + ')' });
                }

                const headerEnd = part.indexOf('\r\n\r\n');
                if (headerEnd < 0) continue;
                const data = Buffer.from(part.slice(headerEnd + 4, part.lastIndexOf('\r\n')), 'binary');
                if (!data.length) return sendJSON(res, 400, { error: 'That file was empty' });

                // Date suffix rather than overwrite, so nothing is ever replaced.
                let target = path.join(folder, safe);
                if (fs.existsSync(target)) {
                    const stem = path.basename(safe, ext);
                    const stamp = new Date().toISOString().slice(0, 10);
                    let n = 1;
                    do {
                        target = path.join(folder, stem + ' (' + stamp + (n > 1 ? ' ' + n : '') + ')' + ext);
                        n++;
                    } while (fs.existsSync(target) && n < 50);
                }

                try {
                    fs.writeFileSync(target, data);
                } catch (e) {
                    console.error('[DOC UPLOAD]', e.message);
                    return sendJSON(res, 500, { error: 'Could not save the file' });
                }
                invalidateDocCache();   // new library upload — refresh the scan cache
                const rel = path.relative(findDocRoot(), target).replace(/\\/g, '/');
                console.log('[DOC UPLOAD] ' + data.length + ' bytes -> ' + rel);
                return sendJSON(res, 200, {
                    success: true, name: path.basename(target), relPath: rel, bytes: data.length,
                    renamed: path.basename(target) !== safe
                });
            }
            sendJSON(res, 400, { error: 'No file found in the upload' });
        });
        return;
    }

    /* Serves one indexed file. The path is caller-supplied, so resolveDocPath
       confines it to DOC_ROOT; anything escaping is a flat 404 rather than an
       explanation. Requires the same login as the rest of the site — these are
       children's records and must never be reachable by URL alone. */
    if (req.method === 'GET' && url.startsWith('/api/doc-file')) {
        // Same tier as the rest of the library (see /api/doc-index): any signed-in staff
        // member may open a monitoring-evidence file, so guard with checkClassroomAuth.
        if (!checkClassroomAuth(req, res)) return;
        const rel = new URLSearchParams(req.url.split('?')[1] || '').get('path');
        const full = resolveDocPath(rel);
        if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
            res.writeHead(404); return res.end('Not found');
        }
        const ext = path.extname(full).toLowerCase();
        // The table is MIME, not MIME_TYPES. Referencing the wrong name threw a
        // ReferenceError here before any response was written, so every request
        // for a document that existed hung the browser indefinitely while the
        // 404 path — which never reached this line — worked perfectly.
        const mime = MIME[ext] || 'application/octet-stream';
        // Attachment for anything not safely previewable, so nothing renders inline
        // that could carry script.
        const inline = ['.pdf', '.png', '.jpg', '.jpeg', '.txt'].includes(ext);
        /* Read fully, then send in one write — deliberately NOT a stream.

           createReadStream().pipe(res) never completes against this server's
           HTTPS response: the request hangs with no response at all and no error
           raised, so an error handler cannot catch it. Verified against the live
           site — doc-index (10 KB) and the ISBE page itself (185 KB) both return
           promptly because they read and send in one go, while any streamed file
           times out regardless of type or size.

           Buffering is fine here: the largest document in the library is a few
           megabytes, and correctness beats memory efficiency for a handful of
           compliance PDFs. */
        let buf;
        try {
            buf = fs.readFileSync(full);
        } catch (err) {
            console.log('[DOC ERROR] ' + rel + ' -> ' + err.message);
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            return res.end('Could not read that document');
        }
        res.writeHead(200, {
            'Content-Type': mime,
            // Lets the browser tell a finished response from a stalled one.
            'Content-Length': buf.length,
            'Content-Disposition': (inline ? 'inline' : 'attachment')
                + '; filename="' + path.basename(full).replace(/"/g, '') + '"',
            'X-Content-Type-Options': 'nosniff'
        });
        return res.end(buf);
    }

    /* Archives one evidence file.

       MOVES it into an _Archive folder beside the item folder it came from. It never
       deletes and never overwrites: if the name is taken in the archive, the incoming
       copy gets a dated suffix, so a mistake is undone by moving the file back rather
       than by recovering something that is already gone.

       The original folder name is preserved inside the archive, because "which item
       was this evidence for" is the question anyone looking in there will have. */
    if (req.method === 'POST' && url === '/api/doc-archive') {
        // Same tier as the rest of the library (see /api/doc-index).
        if (!checkClassroomAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const rel = String(d.relPath || '').trim();
            if (!rel) return sendJSON(res, 400, { error: 'relPath required' });
            const r = archiveDocFile(rel);
            return sendJSON(res, r.status, r.body);
        });
    }

    /* Replace one evidence file with a newer version — the "keep it current each year"
       action on a compliance card.

       POST /api/doc-replace?path=<relPath of the file being replaced>   (multipart file)

       The NEW file is written first, beside the old one, and only once it is safely on
       disk is the old one moved to _Archive. So a failure at any point leaves the item
       with at least one copy of its evidence; it can never end up with none.

       Naming. The new file keeps the OLD file's item prefix and evidence-type tag —
       "CB2 [dcfs-license] - " — so it is still attributed to the same item and the same
       evidence row stays blue, but takes the NEW file's own name after it. A renewed
       licence is named for its new expiry, not left wearing last year's date. A file with
       no such prefix (one living inside an item's own folder) simply keeps the new
       file's name, in the same folder. Never overwrites: a taken name gets a dated
       suffix, as every other upload does. */
    if (req.method === 'POST' && url.startsWith('/api/doc-replace')) {
        if (!checkAuth(req, res)) return;
        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        const oldRel = String(qs.get('path') || '').trim();
        const oldFull = resolveDocPath(oldRel);
        if (!oldRel || !oldFull || !fs.existsSync(oldFull) || !fs.statSync(oldFull).isFile()) {
            return sendJSON(res, 404, { error: 'The file being replaced is not in the library' });
        }
        // Refuse up front if the old copy could not be archived afterwards, so we never
        // write a new file and then strand two "current" copies side by side.
        const plan = archiveTargetFor(oldRel);
        if (plan.error) return sendJSON(res, 400, { error: plan.error });
        const folder = path.dirname(oldFull);

        const MAX = 40 * 1024 * 1024;
        let body = [], size = 0, aborted = false;
        req.on('data', chunk => {
            if (aborted) return;
            size += chunk.length;
            if (size > MAX) {
                aborted = true;
                sendJSON(res, 413, { error: 'File is larger than 40 MB' });
                req.destroy();
                return;
            }
            body.push(chunk);
        });
        req.on('end', () => {
            if (aborted) return;
            const ct = req.headers['content-type'] || '';
            const boundary = ct.split('boundary=')[1];
            if (!boundary) return sendJSON(res, 400, { error: 'Not a file upload' });
            const parts = Buffer.concat(body).toString('binary').split('--' + boundary);
            for (const part of parts) {
                if (!part.includes('filename=')) continue;
                const m = part.match(/filename="([^"]*)"/);
                if (!m || !m[1]) continue;
                // UTF-8 file name, decoded from the 'binary' split (see picc-evidence-upload).
                let safe = path.basename(Buffer.from(m[1], 'binary').toString('utf8').replace(/\0/g, ''))
                    .replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
                if (!safe) safe = 'upload';
                const ext = path.extname(safe).toLowerCase();
                const ALLOWED = ['.pdf', '.png', '.jpg', '.jpeg', '.docx', '.xlsx', '.doc', '.xls', '.txt'];
                if (!ALLOWED.includes(ext)) {
                    return sendJSON(res, 400, { error: 'That file type is not accepted (' + (ext || 'no extension') + ')' });
                }
                const headerEnd = part.indexOf('\r\n\r\n');
                if (headerEnd < 0) continue;
                const data = Buffer.from(part.slice(headerEnd + 4, part.lastIndexOf('\r\n')), 'binary');
                if (!data.length) return sendJSON(res, 400, { error: 'That file was empty' });

                const name = docReplacementName(path.basename(oldFull), safe);
                const nExt = path.extname(name);
                const nStem = name.slice(0, name.length - nExt.length);
                let target = path.join(folder, name);
                if (fs.existsSync(target)) {
                    const stamp = new Date().toISOString().slice(0, 10);
                    let n = 1;
                    do {
                        target = path.join(folder, nStem + ' (' + stamp + (n > 1 ? ' ' + n : '') + ')' + nExt);
                        n++;
                    } while (fs.existsSync(target) && n < 50);
                }
                try {
                    fs.writeFileSync(target, data);
                } catch (e) {
                    console.error('[DOC REPLACE] write failed:', e.message);
                    return sendJSON(res, 500, { error: 'Could not save the new version; the old one is untouched' });
                }
                invalidateDocCache();
                const root = findDocRoot();
                const newRel = path.relative(root, target).replace(/\\/g, '/');
                // New copy is safe on disk. Now retire the old one.
                const a = archiveDocFile(oldRel);
                if (a.status !== 200) {
                    /* Both copies are now present — not ideal, but no evidence is lost, and
                       saying so plainly lets the office remove the old one by hand. */
                    console.error('[DOC REPLACE] saved ' + newRel + ' but could not archive ' + oldRel);
                    return sendJSON(res, 200, {
                        success: true, partial: true, name: path.basename(target), relPath: newRel,
                        warning: 'The new version was saved, but the old one could not be moved to the archive ('
                            + (a.body && a.body.error) + '). Remove the old one by hand.'
                    });
                }
                console.log('[DOC REPLACE] ' + oldRel + '  =>  ' + newRel);
                return sendJSON(res, 200, {
                    success: true, name: path.basename(target), relPath: newRel,
                    archivedTo: a.body.archivedTo
                });
            }
            sendJSON(res, 400, { error: 'No file found in the upload' });
        });
        return;
    }

    /* Rename one evidence file in place.  POST { relPath, newName }

       Same folder, same contents, new name — e.g. "PI hours 2025-26.docx" becomes
       "PI Program Schedule.docx", a name that does not go stale every year.

       Rules, each for a reason:
         - Monitoring-visit files only (isMonitoringRel). Child and staff files are
           pointed at by database rows, which a rename would orphan.
         - The extension is kept. Typing ".pdf" onto a Word file does not convert it; it
           just makes a file nothing can open.
         - Our "CB1 [class-schedules] - " prefix is kept on a loose file, using the same
           rule as Update (docReplacementName). Without it the indexer can no longer tell
           which item the file belongs to, and it would vanish from its card.
         - Never overwrites: a name already taken in that folder is refused, not replaced.
         - A checked-out file cannot be renamed — whoever has it out would check it back
           in under the old name. Its DocumentMeta row (check-out, notes) follows the new
           path otherwise. */
    if (req.method === 'POST' && url === '/api/doc-rename') {
        if (!checkAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const rel = String(d.relPath || '').trim();
            const full = resolveDocPath(rel);
            if (!rel || !full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
                return sendJSON(res, 404, { error: 'That file is not in the library' });
            }
            if (!isMonitoringRel(rel)) {
                return sendJSON(res, 400, { error: 'Only monitoring-visit evidence can be renamed here.' });
            }
            const oldName = path.basename(full);
            const ext = path.extname(oldName);
            let wanted = path.basename(String(d.newName || '').replace(/\0/g, ''))
                .replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
            // Keep the real extension whatever was typed.
            if (path.extname(wanted).toLowerCase() === ext.toLowerCase()) wanted = wanted.slice(0, -ext.length).trim();
            if (!wanted) return sendJSON(res, 400, { error: 'Please give the file a name.' });
            if (wanted.length > 180) return sendJSON(res, 400, { error: 'That name is too long.' });
            /* "File under" an evidence line: { item: 'CB1', type: 'pi-program-schedule' }.
               The line turns blue only when the name carries its [code], so the file is
               named "<item> [<code>] - <name>", replacing any item prefix/tag it had.
               Both values are checked against tight shapes — they become part of a
               filename. Without them this is a plain rename that keeps the old prefix. */
            let newName;
            if (d.type !== undefined || d.item !== undefined) {
                const code = String(d.type || '').trim().toLowerCase();
                const item = String(d.item || '').trim();
                if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(code) || code.length > 60) {
                    return sendJSON(res, 400, { error: 'Which evidence line?' });
                }
                if (!/^(?:(?:CB|PI)\d+(?:\.[A-Z](?:-[A-Z])?)?|Item\d+(?:\.[A-Z])?)$/i.test(item)) {
                    return sendJSON(res, 400, { error: 'Which compliance item?' });
                }
                const bare = wanted.replace(DOC_ITEM_PREFIX_RE, '').trim() || wanted;
                newName = item + ' [' + code + '] - ' + bare + ext;
            } else {
                newName = docReplacementName(oldName, wanted + ext);
            }
            if (newName === oldName) return sendJSON(res, 200, { success: true, unchanged: true, name: oldName, relPath: rel });
            const target = path.join(path.dirname(full), newName);
            // Case-only rename ("pi hours" -> "PI Hours") is the same file on Windows.
            const caseOnly = target.toLowerCase() === full.toLowerCase();
            if (!caseOnly && fs.existsSync(target)) {
                return sendJSON(res, 409, { error: 'There is already a file called "' + newName + '" in that folder.' });
            }
            // Refuse while checked out.
            const meta = runSQLRows(
                `SELECT ISNULL(CheckedOutBy,'') AS CheckedOutBy FROM DocumentMeta WHERE RelPath=${esc(rel)}`,
                docMetaEnsureSQL() + 'GO\n');
            if (!meta.ok) return sendJSON(res, 500, { error: 'Could not check whether the file is checked out: ' + meta.error });
            if (meta.rows.length && String(meta.rows[0].CheckedOutBy || '').trim()) {
                return sendJSON(res, 409, { error: 'Checked out by ' + meta.rows[0].CheckedOutBy + ' \u2014 check it in before renaming.' });
            }
            try {
                if (caseOnly) {
                    const tmp = full + '.renaming';
                    fs.renameSync(full, tmp);
                    fs.renameSync(tmp, target);
                } else {
                    fs.renameSync(full, target);
                }
            } catch (e) {
                console.error('[DOC RENAME] ' + rel + ': ' + e.message);
                return sendJSON(res, 500, { error: 'Could not rename it: ' + e.message });
            }
            invalidateDocCache();
            const newRel = path.relative(findDocRoot(), target).replace(/\\/g, '/');
            // Carry any notes row over to the new path. Best-effort: the file itself is
            // already renamed, which is the part that matters.
            const mv = runSQL(docMetaEnsureSQL() + 'GO\n'
                + `UPDATE DocumentMeta SET RelPath=${esc(newRel)},UpdatedAt=GETDATE() WHERE RelPath=${esc(rel)}`);
            if (!mv.ok || mv.sqlError) console.error('[DOC RENAME] notes row not moved for ' + rel);
            console.log('[DOC RENAME] ' + rel + '  ->  ' + newRel);
            return sendJSON(res, 200, { success: true, name: newName, relPath: newRel });
        });
    }

    /* The PI monitors' enrollment spreadsheet (Active + Exited tabs), filled in from our own
       records, as a download. GET /api/pi-enrollment-sheet[?asOf=YYYY-MM-DD]; asOf is the
       Prep Meeting date and defaults to today. Centre admin: it carries every PI child's
       name and birth date and the parents' names. Warnings (a missing parent name, an
       inactive child with no leaving date ...) travel in X-Enroll-Warnings so the page can
       show them; they are never silently dropped, and a failed read is an error, not a
       short list. See pi-enrollment-sheet.js. */
    if (req.method === 'GET' && url.startsWith('/api/pi-enrollment-sheet')) {
        if (!checkAuth(req, res)) return;
        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        let out;
        try { out = piEnrollmentSheet.generate(qs.get('asOf') || ''); }
        catch (e) {
            console.error('[PI ENROLLMENT SHEET] failed:', e);
            return sendJSON(res, 500, { error: 'Could not build the spreadsheet: ' + e.message });
        }
        if (out.error) return sendJSON(res, out.status || 500, { error: out.error });
        const fileName = 'FY27 Enrollment Spreadsheet for CB-FCCH - Children of Promise (as of ' + out.asOf + ').xlsm';
        res.writeHead(200, {
            'Content-Type': 'application/vnd.ms-excel.sheet.macroEnabled.12',
            'Content-Disposition': 'attachment; filename="' + fileName.replace(/[^\w .()-]/g, '_') + '"',
            'Content-Length': out.buffer.length,
            'Cache-Control': 'no-store',
            'X-Enroll-Active': String(out.activeCount),
            'X-Enroll-Exited': String(out.exitedCount),
            'X-Enroll-Warnings': encodeURIComponent(JSON.stringify(out.warnings || []))
        });
        return res.end(out.buffer);
    }

    /* ── Families (family-data.js) ─────────────────────────────────────────────────
       GET  /api/family/:id            the child's household, parents/guardians, siblings, risk answers
       PUT  /api/family/:id            save them from the Enrolled Students form
       POST /api/family/:id/link       { householdId } join a sibling's family, or { separate:true }
       GET  /api/family-households     families to choose from when linking siblings
       GET  /api/family-backfill       what the one-time setup would write (writes nothing)
       POST /api/family-backfill       { confirm:[ids] } write it; uncertain matches only if confirmed
       Centre admin throughout: the risk answers are the most sensitive data the centre holds. */
    {
        const fm = url.match(/^\/api\/family\/(\d+)(\/link)?$/);
        if (fm) {
            if (!checkAuth(req, res)) return;
            const sid = parseInt(fm[1], 10);
            const reply = out => out.error ? sendJSON(res, out.status || 500, { error: out.error }) : sendJSON(res, 200, out);
            if (req.method === 'GET' && !fm[2]) return reply(family.read(sid));
            if ((req.method === 'PUT' && !fm[2]) || (req.method === 'POST' && fm[2])) {
                return readBody(req, (err, d) => {
                    if (err || !d) return sendJSON(res, 400, { error: 'Invalid JSON' });
                    const out = fm[2] ? family.link(sid, d, actorLabel(req)) : family.save(sid, d, actorLabel(req));
                    if (out.error) return sendJSON(res, out.status || 500, { error: out.error });
                    return sendJSON(res, 200, Object.assign({ success: true }, out));
                });
            }
            return sendJSON(res, 405, { error: 'Method not allowed' });
        }
    }
    if (req.method === 'GET' && url === '/api/family-households') {
        if (!checkAuth(req, res)) return;
        const out = family.households();
        return out.error ? sendJSON(res, out.status || 500, { error: out.error }) : sendJSON(res, 200, out);
    }
    if (url === '/api/family-backfill' && (req.method === 'GET' || req.method === 'POST')) {
        if (!checkAuth(req, res)) return;
        if (req.method === 'GET') {
            const out = family.plan();
            return out.error ? sendJSON(res, out.status || 500, { error: out.error }) : sendJSON(res, 200, out);
        }
        return readBody(req, (err, d) => {
            if (err || !d) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const out = family.applyPlan(Array.isArray(d.confirm) ? d.confirm : [], actorLabel(req));
            if (out.error) return sendJSON(res, out.status || 500, { error: out.error });
            console.log('[FAMILY BACKFILL]', JSON.stringify(out.done));
            return sendJSON(res, out.ok ? 200 : 500, { success: out.ok, done: out.done, errors: out.errors || [] });
        });
    }

    /* The "Spreadsheet details" screen behind the PI Enrollment Spreadsheet button: one row
       per child with what the spreadsheet will use from our records and what staff have
       typed over it (exit reason, notes, a corrected first day in PI, an exit date for a
       child who left before dates were recorded). Saved in PiEnrollmentNotes so every
       download includes them. Centre admin, like the download itself. */
    /* GET /api/pi-first-days -> { firstDays: { studentId: 'YYYY-MM-DD' } }: the first day in
       PI typed on Spreadsheet details, so Child Files shows the same enrolled date the
       spreadsheet prints. Dates only, no names, so any signed-in staff may read it. */
    if (req.method === 'GET' && url === '/api/pi-first-days') {
        if (!checkClassroomAuth(req, res)) return;
        let out;
        try { out = piEnrollmentSheet.firstDays(); }
        catch (e) { return sendJSON(res, 500, { error: 'Could not read the typed first days: ' + e.message }); }
        if (!out.ok) return sendJSON(res, 500, { error: out.error });
        return sendJSON(res, 200, { firstDays: out.map });
    }
    if (req.method === 'GET' && url.startsWith('/api/pi-enrollment-review')) {
        if (!checkAuth(req, res)) return;
        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        let out;
        try { out = piEnrollmentSheet.review(qs.get('asOf') || ''); }
        catch (e) {
            console.error('[PI ENROLLMENT REVIEW] failed:', e);
            return sendJSON(res, 500, { error: 'Could not read the spreadsheet details: ' + e.message });
        }
        if (out.error) return sendJSON(res, out.status || 500, { error: out.error });
        return sendJSON(res, 200, out);
    }
    if (req.method === 'POST' && url === '/api/pi-enrollment-notes') {
        if (!checkAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err || !d) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const out = piEnrollmentSheet.saveNote(d, actorLabel(req));
            if (out.error) return sendJSON(res, out.status || 500, { error: out.error });
            return sendJSON(res, 200, { success: true });
        });
    }

    /* Export the monitoring evidence as one ZIP laid out exactly like the monitor's
       SharePoint site — see buildMonitoringExport() for how files are placed. */
    if (req.method === 'GET' && url.startsWith('/api/monitoring-export')) {
        if (!checkAuth(req, res)) return;
        const qs = new URLSearchParams(req.url.split('?')[1] || '');
        const program = qs.get('program') === 'PFA' ? 'PFA' : 'PI';
        const year = resolveSchoolYear(qs.get('year'));
        let plan;
        try { plan = buildMonitoringExport(program, year); }
        catch (e) {
            console.error('[EXPORT] plan failed:', e);
            return sendJSON(res, 500, { error: 'Could not build the export: ' + e.message });
        }
        if (plan.error) return sendJSON(res, plan.status || 500, { error: plan.error });
        const fileName = plan.zipName.replace(/[^\w .()-]/g, '_') + '.zip';
        try {
            res.writeHead(200, {
                'Content-Type': 'application/zip',
                'Content-Disposition': 'attachment; filename="' + fileName + '"',
                'Cache-Control': 'no-store',
                'X-Export-Files': String(plan.entries.length)
            });
            writeZip(res, plan.entries);   // streams; ends the response itself
        } catch (e) {
            console.error('[EXPORT] zip failed:', e);
            try { res.end(); } catch (e2) { /* already gone */ }
        }
        return;
    }

    // Check a file out or back in. Sending a blank name checks it back in.
    if (req.method === 'POST' && url === '/api/doc-checkout') {
        // Same tier as the rest of the library (see /api/doc-index).
        if (!checkClassroomAuth(req, res)) return;
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const rel = String(d.relPath || '').trim();
            if (!rel) return sendJSON(res, 400, { error: 'relPath required' });
            if (!resolveDocPath(rel)) return sendJSON(res, 400, { error: 'Path outside the library' });
            const by = String(d.checkedOutBy || '').trim();
            const sql = docMetaEnsureSQL() + 'GO\n'
                + `IF EXISTS (SELECT 1 FROM DocumentMeta WHERE RelPath=${esc(rel)})
    UPDATE DocumentMeta SET CheckedOutBy=${esc(by)},CheckedOutDate=${esc(d.checkedOutDate)},DueBackDate=${esc(d.dueBackDate)},Notes=${esc(d.notes)},UpdatedAt=GETDATE() WHERE RelPath=${esc(rel)}
ELSE
    INSERT INTO DocumentMeta (RelPath,ItemNumber,SchoolYear,Owner,CheckedOutBy,CheckedOutDate,DueBackDate,Notes)
    VALUES (${esc(rel)},${esc(d.itemNumber)},${esc(d.schoolYear)},${esc(d.owner)},${esc(by)},${esc(d.checkedOutDate)},${esc(d.dueBackDate)},${esc(d.notes)})`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            return sendJSON(res, 200, { success: true, checkedOut: !!by });
        });
    }

    /* ── Staff development plans (PICC PI9) ──
       Returns every plan and goal, current and superseded, so the page can show
       history. The caller picks the current one; the server does not hide the
       older versions, because they are the evidence of timelines PI9 asks for. */
    if (req.method === 'GET' && url === '/api/dev-plans') {
        const actor = requireActor(req, res);
        if (!actor) return;
        const pCols = ['Id'].concat(DEVPLAN_COLUMNS.map(([c]) => c));
        const gCols = ['Id'].concat(DEVGOAL_COLUMNS.map(([c]) => c));
        const r = runSQL(staffDevPlanEnsureSQL() + 'GO\n'
            + `SELECT ${pCols.map(c => /^(Id|StaffId)$/.test(c) ? c : txCol(c)).join(',')} FROM StaffDevelopmentPlan ORDER BY StaffId, PlanDate DESC, Id DESC`);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const plans = r.data.trim().split('\n').filter(l => /^\s*\d+\s*\|/.test(l)).map(l => {
            const v = l.split('|').map(x => x.trim());
            const o = {};
            pCols.forEach((c, i) => { o[c] = /^(Id|StaffId)$/.test(c) ? v[i] : txDecode(v[i]); });
            return o;
        });
        const g = runSQL(staffDevPlanEnsureSQL() + 'GO\n'
            + `SELECT ${gCols.map(c => /^(Id|PlanId|SortOrder)$/.test(c) ? c : txCol(c)).join(',')} FROM StaffDevelopmentGoal ORDER BY PlanId, SortOrder, Id`);
        const goals = (!g.ok ? [] : g.data.trim().split('\n').filter(l => /^\s*\d+\s*\|/.test(l)).map(l => {
            const v = l.split('|').map(x => x.trim());
            const o = {};
            gCols.forEach((c, i) => { o[c] = /^(Id|PlanId|SortOrder)$/.test(c) ? v[i] : txDecode(v[i]); });
            return o;
        }));

        /* A staff member sees their own plans and the goals hanging off them, and
           nothing else. Goals are filtered by the surviving plan ids rather than by
           staff id, because a goal records only which plan it belongs to — filtering
           them independently would either leak a colleague's goals or orphan the
           person's own. Superseded versions of their own plan are kept: the dated
           history is what PI9 asks for, and it is their history. */
        if (!actor.director && !actor.admin) {
            const mine = parseInt(actor.staffId, 10);
            const myPlans = plans.filter(p => parseInt(p.StaffId, 10) === mine);
            const myPlanIds = new Set(myPlans.map(p => String(p.Id)));
            return sendJSON(res, 200, {
                plans: myPlans,
                goals: goals.filter(x => myPlanIds.has(String(x.PlanId)))
            });
        }
        return sendJSON(res, 200, { plans, goals });
    }

    // POST a new plan. Any existing active plan for that person is superseded
    // rather than deleted, so the dated history survives.
    if (req.method === 'POST' && url === '/api/dev-plans') {
        const actor = requireActor(req, res);
        if (!actor) return;
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const staffId = parseInt(d.staffId);
            if (!staffId) return sendJSON(res, 400, { error: 'staffId required' });
            // Writing a plan for somebody else would also supersede their current
            // one, so this refuses rather than quietly filing it under the caller.
            if (!actorMayTouch(actor, staffId)) {
                return sendJSON(res, 403, { error: 'You can only write your own plan' });
            }
            const cols = DEVPLAN_COLUMNS.map(([c]) => c).join(',');
            const vals = DEVPLAN_COLUMNS.map(([c, key]) =>
                c === 'StaffId' ? staffId
                : c === 'Status' ? esc(d.status || 'Active')
                : esc(d[key])).join(',');
            /* One plan per person per program year. The mid-year and year-end
               reviews are sections ON that plan, not separate records, so
               superseding is scoped to the year alone. Re-issuing a plan for the
               same year replaces it and keeps the old copy as history. */
            const sameCycle = `StaffId=${staffId} AND ISNULL(Status,'Active')='Active'`
                + ` AND ISNULL(SchoolYear,'')=${esc(d.schoolYear || '')}`;
            const sql = staffDevPlanEnsureSQL() + 'GO\n'
                + `UPDATE StaffDevelopmentPlan SET Status='Superseded',UpdatedAt=GETDATE() WHERE ${sameCycle};\n`
                /* Tag the identity so it can be found unambiguously. A bare
                   SELECT SCOPE_IDENTITY() gets lost among sqlcmd's row-count
                   messages, and matching the first number in the output returned
                   0 — which silently detached every goal from its plan. */
                + `INSERT INTO StaffDevelopmentPlan (${cols}) VALUES (${vals});`
                + `SELECT 'NEWID=' + CAST(SCOPE_IDENTITY() AS VARCHAR(20))`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            const m = (r.data || '').match(/NEWID=(\d+)/);
            return sendJSON(res, 200, { success: true, id: m ? m[1] : null });
        });
    }

    // PUT edits a plan in place, for correcting the current one without
    // generating a spurious new version.
    if (req.method === 'PUT' && url.startsWith('/api/dev-plans/')) {
        const actor = requireActor(req, res);
        if (!actor) return;
        const id = parseInt(url.split('/')[3]);
        if (!id) return sendJSON(res, 400, { error: 'Plan id required' });
        if (!actor.director && !actor.admin) {
            const owner = devPlanStaffId(id);
            if (!owner.ok) return sendJSON(res, 500, { error: owner.error });
            if (!actorMayTouch(actor, owner.staffId)) {
                return sendJSON(res, 403, { error: 'That plan is not yours' });
            }
        }
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const sets = DEVPLAN_COLUMNS.filter(([, key]) => d[key] !== undefined)
                .map(([c, key]) => `${c}=${esc(d[key])}`);
            if (!sets.length) return sendJSON(res, 400, { error: 'Nothing to update' });
            const r = runSQL(staffDevPlanEnsureSQL() + 'GO\n'
                + `UPDATE StaffDevelopmentPlan SET ${sets.join(',')},UpdatedAt=GETDATE() WHERE Id=${id}`);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            return sendJSON(res, 200, { success: true });
        });
    }

    // Goals: upsert by id, or insert when no id is supplied.
    if (req.method === 'POST' && url === '/api/dev-goals') {
        const actor = requireActor(req, res);
        if (!actor) return;
        return readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const id = parseInt(d.id);

            /* Ownership is followed through the plan, because a goal names only its
               plan. Checked for both shapes of this request: editing an existing
               goal is reached through the goal, adding a new one through the plan it
               is being added to. Missing the second would leave a staff member able
               to append goals to a colleague's plan. */
            if (!actor.director && !actor.admin) {
                const owner = id ? devGoalStaffId(id) : devPlanStaffId(d.planId);
                if (!owner.ok) return sendJSON(res, 500, { error: owner.error });
                if (!actorMayTouch(actor, owner.staffId)) {
                    return sendJSON(res, 403, { error: 'That plan is not yours' });
                }
            }

            let sql;
            if (id) {
                const sets = DEVGOAL_COLUMNS.filter(([, key]) => d[key] !== undefined)
                    .map(([c, key]) => c === 'SortOrder' || c === 'PlanId'
                        ? `${c}=${parseInt(d[key]) || 0}` : `${c}=${esc(d[key])}`);
                if (!sets.length) return sendJSON(res, 400, { error: 'Nothing to update' });
                sql = `UPDATE StaffDevelopmentGoal SET ${sets.join(',')},UpdatedAt=GETDATE() WHERE Id=${id}`;
            } else {
                const planId = parseInt(d.planId);
                if (!planId) return sendJSON(res, 400, { error: 'planId required' });
                const cols = DEVGOAL_COLUMNS.map(([c]) => c).join(',');
                const vals = DEVGOAL_COLUMNS.map(([c, key]) =>
                    c === 'PlanId' ? planId
                    : c === 'SortOrder' ? (parseInt(d.sortOrder) || 0)
                    : esc(d[key])).join(',');
                sql = `INSERT INTO StaffDevelopmentGoal (${cols}) VALUES (${vals});`
                    + `SELECT 'NEWID=' + CAST(SCOPE_IDENTITY() AS VARCHAR(20))`;
            }
            const r = runSQL(staffDevPlanEnsureSQL() + 'GO\n' + sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            const m = (r.data || '').match(/NEWID=(\d+)/);
            return sendJSON(res, 200, { success: true, id: id || (m ? m[1] : null) });
        });
    }

    if (req.method === 'DELETE' && url.startsWith('/api/dev-goals/')) {
        const actor = requireActor(req, res);
        if (!actor) return;
        const id = parseInt(url.split('/')[3]);
        if (!id) return sendJSON(res, 400, { error: 'Goal id required' });
        if (!actor.director && !actor.admin) {
            const owner = devGoalStaffId(id);
            if (!owner.ok) return sendJSON(res, 500, { error: owner.error });
            if (!actorMayTouch(actor, owner.staffId)) {
                return sendJSON(res, 403, { error: 'That plan is not yours' });
            }
        }
        const r = runSQL(staffDevPlanEnsureSQL() + 'GO\n'
            + `DELETE FROM StaffDevelopmentGoal WHERE Id=${id}`);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        return sendJSON(res, 200, { success: true });
    }

    // GET all staff training records (internal - protected)
    if (req.method === 'GET' && url === '/api/staff-training') {
        if (!checkAuth(req, res)) return;
        const sql = staffTrainingEnsureSQL() + 'GO\n'
            + `SELECT Id,StaffId,${txCol('TrainingKey')},${txCol('CompletedDate')},${txCol('EvidenceLink')},${txCol('Notes')} FROM StaffTraining`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = r.data.trim().split('\n')
            .filter(l => /^\s*\d+\s*\|/.test(l))
            .map(l => {
                const v = l.split('|').map(x => x.trim());
                return {
                    Id: v[0], StaffId: v[1], TrainingKey: txDecode(v[2]),
                    CompletedDate: txDecode(v[3]), EvidenceLink: txDecode(v[4]), Notes: txDecode(v[5])
                };
            });
        return sendJSON(res, 200, rows);
    }

    /* The Registry-verified trainings on ONE person's newest filed PDR, for the staff
       portal's "Silver trainings" cards. GET /api/staff-pdr-trainings?staffId=N
       A staff member gets their own; an admin, anyone's. Reports "no PDR filed" and
       "could not read it" as themselves, never as an empty list, so a card is only ever
       left un-green because the training is genuinely not on the PDR. */
    if (req.method === 'GET' && url.startsWith('/api/staff-pdr-trainings')) {
        const actor = requireActor(req, res);
        if (!actor) return;
        const asked = parseInt(new URLSearchParams(req.url.split('?')[1] || '').get('staffId') || 0, 10);
        const staffId = (actor.director || actor.admin) ? asked : parseInt(actor.staffId, 10);
        if (!staffId) return sendJSON(res, 400, { error: 'Which staff member? (no staffId)' });
        if (!actorMayTouch(actor, staffId)) return sendJSON(res, 403, { error: 'You can only see your own PDR.' });

        /* The NEWEST PDR filed for the person. A PDR the person handed in themselves sits as
           'Pending' until the office confirms it; it is still their newest record, so it is read
           (and reported as unconfirmed) rather than ignored, which had made a newly handed-in PDR
           look as if it did not exist. */
        // A PDR linked from the library carries LinkedDate instead of UploadedDate; either counts as "when filed".
        const links = runSQLRows(`SELECT RelPath, COALESCE(NULLIF(UploadedDate,''), NULLIF(LinkedDate,''), CONVERT(NVARCHAR(30), CreatedAt, 126), '') AS UploadedDate,
                   ISNULL(Status,'Confirmed') AS Status
            FROM StaffFileLinks
            WHERE StaffId=${staffId} AND ISNULL(Status,'Confirmed') IN ('Confirmed','Pending') AND RelPath LIKE 'Staff/Staff PDRs/%'`,
            staffFileLinksEnsureSQL() + 'GO\n');
        if (!links.ok) return sendJSON(res, 500, { error: 'Could not read the PDR list: ' + links.error });
        const who = runSQLRows(`SELECT ISNULL(Name,'') AS Name, ISNULL(RegistryId,'') AS RegistryId FROM Staff WHERE Id=${staffId}`);
        if (!who.ok) return sendJSON(res, 500, { error: 'Could not read the staff record: ' + who.error });
        const person = who.rows[0] || { Name: '', RegistryId: '' };

        const root = findDocRoot();
        if (!root) return sendJSON(res, 500, { error: 'The document library is not reachable from the server.' });

        /* Candidates: every PDR linked to the person, PLUS any PDF in Staff/Staff PDRs whose
           file name carries their name or Registry number but was never linked (a file put in
           the folder directly, or through the library rather than "Update PDR"). Before this,
           an unlinked PDR sitting in the folder read as "no PDR filed".
           The newest by file date is read first, and it only counts if the PDR's own Registry
           number is this person's; otherwise the next one is tried. */
        const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const nameParts = String(person.Name || '').trim().split(/\s+/).filter(Boolean);
        const first = norm(nameParts[0]), last = norm(nameParts[nameParts.length - 1]);
        const reg = String(person.RegistryId || '').trim().toUpperCase();
        const cands = new Map();
        links.rows.forEach(l => cands.set(String(l.RelPath), { rel: String(l.RelPath), status: String(l.Status) }));
        try {
            const dir = path.join(root, STAFF_DOC_ROOT_FOLDER, 'Staff PDRs');
            if (fs.existsSync(dir)) {
                fs.readdirSync(dir, { withFileTypes: true }).forEach(e => {
                    if (!e.isFile() || !/\.pdf$/i.test(e.name)) return;
                    const n = norm(e.name);
                    const byName = first && last && first !== last && n.includes(first) && n.includes(last);
                    const byReg = reg && n.includes(reg.toLowerCase());
                    const rel = STAFF_DOC_ROOT_FOLDER + '/Staff PDRs/' + e.name;
                    if ((byName || byReg) && !cands.has(rel)) cands.set(rel, { rel: rel, status: 'Unlinked' });
                });
            }
        } catch (e) { /* folder unreadable: the linked PDRs alone are still tried */ }
        const ordered = Array.from(cands.values()).map(c => {
            const full = path.join(root, ...c.rel.split('/'));
            let mtime = 0;
            try { mtime = fs.statSync(full).mtimeMs; } catch (e) { mtime = -1; }
            return Object.assign(c, { full: full, mtime: mtime });
        }).filter(c => c.mtime >= 0).sort((a, b) => b.mtime - a.mtime);
        if (!ordered.length) return sendJSON(res, 200, { found: false, reason: 'No PDR is filed for this person yet.' });

        let chosen = null, ex = null, pdr = null, lastErr = '';
        for (const c of ordered.slice(0, 8)) {
            const t = pdfToText(c.full);
            if (!t.ok) { lastErr = t.error; continue; }
            const p = parsePdr(t.text);
            if (reg && p.registryId && p.registryId.toUpperCase() !== reg) continue;   // someone else's PDR
            chosen = c; ex = t; pdr = p; break;
        }
        if (!chosen) return sendJSON(res, 500, { error: 'Could not read a PDR for this person' + (lastErr ? ': ' + lastErr : '.') });
        const printed = (String(ex.text).match(/Printed\s+(\d{1,2}\/\d{1,2}\/\d{4})/i) || [])[1] || '';
        return sendJSON(res, 200, {
            // rel: so a page can download this exact PDR through /api/staff-file-download.
            found: true, file: path.basename(chosen.rel), rel: chosen.rel, printed: printed,
            confirmed: chosen.status === 'Confirmed', linked: chosen.status !== 'Unlinked',
            // This calendar year's verified training hours (Sections 3-5), for ExceleRate 4C.
            pdHoursThisYear: pdr.pdHoursThisYear, pdYear: new Date().getFullYear(),
            trainings: pdr.trainings.map(t => ({ date: t.date, title: t.title, hours: t.hours })),
            // Gateways credentials with their award dates (Section One).
            credentials: pdrCredentials(ex.text)
        });
    }

    /* Fill the ExceleRate training dates from the PDRs already filed for each person.
       A Gateways PDR lists every Registry-verified training with its date, so "How ERS
       Works", "Making ECERS-3 Work For You" and ITERS-3 can be read straight off it
       rather than typed. POST /api/staff-training-from-pdrs        -> preview, writes nothing
       POST /api/staff-training-from-pdrs?apply=1 -> writes the "new" rows only.
       It never overwrites a date someone already entered, and a person with no PDR on
       file is reported, not guessed. Reads each person's NEWEST filed PDR. */
    if (req.method === 'POST' && url.startsWith('/api/staff-training-from-pdrs')) {
        if (!checkAuth(req, res)) return;
        const apply = new URLSearchParams(req.url.split('?')[1] || '').get('apply') === '1';
        const KEYS = [
            { key: 'howERSWorks', name: 'How ERS Works', re: /\bhow\s+ers\s+works\b/i },
            { key: 'ecers3', name: 'Making ECERS-3 Work For You', re: /making\s+ecers-?\s*3\s+work/i },
            { key: 'iters3', name: 'ITERS-3 classroom training', re: /\biters-?\s*3\b/i }
        ];
        const staff = runSQLRows(`SELECT Id, ISNULL(Name,'') AS Name, ISNULL(RegistryId,'') AS RegistryId FROM Staff ORDER BY Name`, staffEnsureSQL() + 'GO\n');
        if (!staff.ok) return sendJSON(res, 500, { error: 'Could not read staff: ' + staff.error });
        const links = runSQLRows(`SELECT StaffId, RelPath, ISNULL(UploadedDate,'') AS UploadedDate FROM StaffFileLinks
            WHERE Status='Confirmed' AND RelPath LIKE 'Staff/Staff PDRs/%'`, staffFileLinksEnsureSQL() + 'GO\n');
        if (!links.ok) return sendJSON(res, 500, { error: 'Could not read PDR links: ' + links.error });
        const have = runSQLRows(`SELECT StaffId, TrainingKey, ISNULL(CompletedDate,'') AS CompletedDate FROM StaffTraining`,
            staffTrainingEnsureSQL() + 'GO\n');
        if (!have.ok) return sendJSON(res, 500, { error: 'Could not read existing training: ' + have.error });
        const root = findDocRoot();
        if (!root) return sendJSON(res, 500, { error: 'The document library is not reachable from the server.' });

        const results = [], noPdr = [], unreadable = [], related = [];
        const inserts = [];
        staff.rows.forEach(s => {
            const mine = links.rows.filter(l => String(l.StaffId) === String(s.Id))
                .sort((a, b) => String(b.UploadedDate).localeCompare(String(a.UploadedDate)));
            if (!mine.length) { noPdr.push(s.Name); return; }
            const pdf = path.join(root, ...String(mine[0].RelPath).split('/'));
            if (!fs.existsSync(pdf)) { unreadable.push(s.Name + ' (file missing)'); return; }
            const ex = pdfToText(pdf);
            if (!ex.ok) { unreadable.push(s.Name + ' (' + ex.error + ')'); return; }
            const pdr = parsePdr(ex.text);
            // The PDR must be this person's: same Registry number rule the upload uses.
            if (pdr.registryId && s.RegistryId && pdr.registryId.toUpperCase() !== String(s.RegistryId).toUpperCase()) {
                unreadable.push(s.Name + ' (PDR Registry number ' + pdr.registryId + ' does not match the record)');
                return;
            }
            // Rating-scale trainings that matched none of the three above: shown so a title
            // the matcher does not recognise can be seen rather than silently missed.
            pdr.trainings.filter(t => /ecers|iters|sacers|environment rating|rating scale|\bERS\b/i.test(t.title)
                && !KEYS.some(k => k.re.test(t.title)))
                .forEach(t => related.push(s.Name + ': ' + t.date + ' ' + t.title.replace(/\s+\d+(\.\d+)?\s*\S*$/, '').slice(0, 110)));
            KEYS.forEach(k => {
                const hits = pdr.trainings.filter(t => k.re.test(t.title)).sort((a, b) => a.date.localeCompare(b.date));
                if (!hits.length) return;
                const t = hits[0];          // earliest completion: the date it was first met
                const ex2 = have.rows.find(h => String(h.StaffId) === String(s.Id) && h.TrainingKey === k.key
                    && String(h.CompletedDate).trim());
                const status = ex2 ? (ex2.CompletedDate === t.date ? 'already' : 'differs') : 'new';
                results.push({ staffId: s.Id, name: s.Name, key: k.key, training: k.name, date: t.date,
                    existing: ex2 ? ex2.CompletedDate : '', title: t.title, pdr: mine[0].RelPath, status: status });
                if (status === 'new') {
                    const note = 'From Gateways PDR (' + path.basename(mine[0].RelPath) + '): ' + t.title;
                    inserts.push(`IF NOT EXISTS (SELECT 1 FROM StaffTraining WHERE StaffId=${parseInt(s.Id, 10)} AND TrainingKey=${esc(k.key)} AND ISNULL(CompletedDate,'')<>'')
BEGIN
    DELETE FROM StaffTraining WHERE StaffId=${parseInt(s.Id, 10)} AND TrainingKey=${esc(k.key)};
    INSERT INTO StaffTraining (StaffId,TrainingKey,CompletedDate,EvidenceLink,Notes) VALUES (${parseInt(s.Id, 10)},${esc(k.key)},${esc(t.date)},'',${esc(note.slice(0, 900))});
END`);
                }
            });
        });
        let written = 0;
        if (apply && inserts.length) {
            const w = runSQL(staffTrainingEnsureSQL() + 'GO\n' + inserts.join('\n'));
            if (!w.ok) return sendJSON(res, 500, { error: w.error });
            if (w.sqlError) return sendJSON(res, 500, { error: 'The database refused this change: ' + w.sqlError });
            written = inserts.length;
            console.log('[PDR TRAINING] wrote ' + written + ' training rows from PDRs');
        }
        return sendJSON(res, 200, { applied: apply, written: written, results: results, noPdr: noPdr, unreadable: unreadable, related: related });
    }

    // POST record or clear a staff training (internal - protected)
    // Upserts on (StaffId, TrainingKey). Sending an empty completion with no
    // evidence or notes removes the row, which is how a checkbox un-tick arrives.
    if (req.method === 'POST' && url === '/api/staff-training') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const staffId = parseInt(d.staffId);
            const key = String(d.trainingKey || '').trim();
            if (!staffId || !key) return sendJSON(res, 400, { error: 'staffId and trainingKey are required' });

            const date = String(d.completedDate || '').trim();
            const link = String(d.evidenceLink || '').trim();
            const notes = String(d.notes || '').trim();
            const isEmpty = !date && !link && !notes;

            const where = `StaffId=${staffId} AND TrainingKey=${esc(key)}`;
            const sql = staffTrainingEnsureSQL() + 'GO\n' + (isEmpty
                ? `DELETE FROM StaffTraining WHERE ${where}`
                : `IF EXISTS (SELECT 1 FROM StaffTraining WHERE ${where})
    UPDATE StaffTraining SET CompletedDate=${esc(date)},EvidenceLink=${esc(link)},Notes=${esc(notes)},UpdatedAt=GETDATE() WHERE ${where}
ELSE
    INSERT INTO StaffTraining (StaffId,TrainingKey,CompletedDate,EvidenceLink,Notes) VALUES (${staffId},${esc(key)},${esc(date)},${esc(link)},${esc(notes)})`);
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true, cleared: isEmpty });
        });
        return;
    }

    /* GET the weekly staff schedule for one week.
         /api/staff-schedule?weekStart=YYYY-MM-DD[&staffId=N]
       weekStart is the Monday of the week; an invalid/absent one falls back to the
       current week's Monday so the admin grid and the portal always open on "now".
       staffId narrows the result to one person — that is how a teacher's portal reads
       only their own row. Guarded by checkClassroomAuth so any signed-in staff member
       can READ (a teacher viewing their own schedule); editing is a separate POST
       behind checkAuth. Uses runSQLRows because shift text is free-form. */
    // Exact match, not startsWith: this used to swallow /api/staff-schedule-default and answer
    // it with the current week's shifts, so "Default schedule" filled a week from this week.
    if (req.method === 'GET' && url === '/api/staff-schedule') {
        if (!checkClassroomAuth(req, res)) return;
        const q = new URL(req.url, 'http://x').searchParams;
        const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(q.get('weekStart') || '')
            ? q.get('weekStart') : mondayOf(new Date());
        const staffIdRaw = q.get('staffId');
        const staffId = staffIdRaw != null ? parseInt(staffIdRaw, 10) : NaN;
        // StaffId=0 is the sentinel "week settings" row that holds NoSchoolDays even
        // when no staff are scheduled; include it in the read but strip it from the
        // returned staff rows below. A per-person read (staffId given) also pulls the
        // sentinel so the portal view still learns the week's closed days.
        const scope = isNaN(staffId)
            ? `WeekStart=${esc(weekStart)}`
            : `WeekStart=${esc(weekStart)} AND StaffId IN (0,${staffId})`;
        const r = runSQLRows(
            `SELECT StaffId,ISNULL(Mon,'') AS Mon,ISNULL(Tue,'') AS Tue,ISNULL(Wed,'') AS Wed,
                    ISNULL(Thu,'') AS Thu,ISNULL(Fri,'') AS Fri,ISNULL(NoSchoolDays,'') AS NoSchoolDays,
                    ISNULL(Section,'') AS Section
             FROM StaffSchedule WHERE ${scope}`,
            staffScheduleEnsureSQL() + 'GO\n');
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        // The week's closed days: prefer the sentinel row, else any row that carries it.
        const noSchool = (r.rows.find(x => String(x.StaffId) === '0' && String(x.NoSchoolDays || '').trim())
            || r.rows.find(x => String(x.NoSchoolDays || '').trim()) || {}).NoSchoolDays || '';
        // Never surface the sentinel as a schedulable person.
        const rows = r.rows.filter(x => String(x.StaffId) !== '0');
        return sendJSON(res, 200, {
            weekStart: weekStart,
            schoolYear: currentSchoolYear(),
            noSchoolDays: noSchool,
            rows: rows
        });
    }

    /* POST save one staff member's week (admin only), or broadcast the week's
       NO-SCHOOL days across every row.
         { weekStart, staffId, mon, tue, wed, thu, fri, noSchoolDays }  — upsert one row
         { weekStart, noSchoolDays, broadcastNoSchool:true }            — set the
             closed-days marker on every row of the week at once (the column toggle)
       Upsert keyed on (StaffId, WeekStart). A row with every day blank and no
       no-school marker is deleted, the same "empty means no record" rule the other
       upserts follow. */
    if (req.method === 'POST' && url === '/api/staff-schedule') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const weekStart = String(d.weekStart || '').trim();
            if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
                return sendJSON(res, 400, { error: 'weekStart must be an ISO date (YYYY-MM-DD)' });
            }
            const year = resolveSchoolYear(d.schoolYear);
            // 0-4 = MCS closed Mon..Fri, 5-9 = Children of Promise closed Mon..Fri (day + 5).
            const noSchool = String(d.noSchoolDays || '').replace(/[^0-9,]/g, '').trim();

            // Column toggle: record the week's closed-days. This MUST survive even when
            // the week has no staff rows yet, so it is stored on a sentinel StaffId=0
            // "week settings" row (upserted) rather than only mirrored onto existing
            // staff rows. Mirroring onto the real rows too keeps a per-staff read simple.
            // (The earlier version only UPDATEd existing rows, so toggling no-school on a
            // week with no saved shifts silently persisted nothing and vanished on reload.)
            if (d.broadcastNoSchool) {
                const wk = esc(weekStart);
                const sql = staffScheduleEnsureSQL() + 'GO\n'
                    + `UPDATE StaffSchedule SET NoSchoolDays=${esc(noSchool)},UpdatedAt=GETDATE() WHERE WeekStart=${wk};\n`
                    + `IF EXISTS (SELECT 1 FROM StaffSchedule WHERE StaffId=0 AND WeekStart=${wk})\n`
                    + `    UPDATE StaffSchedule SET NoSchoolDays=${esc(noSchool)},UpdatedAt=GETDATE() WHERE StaffId=0 AND WeekStart=${wk};\n`
                    + `ELSE\n`
                    + `    INSERT INTO StaffSchedule (StaffId,WeekStart,SchoolYear,NoSchoolDays) VALUES (0,${wk},${esc(year)},${esc(noSchool)});`;
                const r = runSQL(sql);
                if (!r.ok) return sendJSON(res, 500, { error: r.error });
                return sendJSON(res, 200, { success: true });
            }

            const staffId = parseInt(d.staffId, 10);
            if (!staffId) return sendJSON(res, 400, { error: 'staffId is required' });
            // Each day: free text, capped to the column width; 'OFF' stays as-is.
            const day = v => String(v == null ? '' : v).trim().slice(0, 40);
            const mon = day(d.mon), tue = day(d.tue), wed = day(d.wed), thu = day(d.thu), fri = day(d.fri);
            const anyDay = mon || tue || wed || thu || fri;
            /* The room section the person is placed under this week ('' = their own room).
               Plain label text: letters, digits, spaces and a few separators, capped to the
               column width, so nothing odd is stored. */
            const section = String(d.section == null ? '' : d.section).replace(/[^A-Za-z0-9 \/&.\-]/g, '').trim().slice(0, 40);

            const where = `StaffId=${staffId} AND WeekStart=${esc(weekStart)}`;
            // Nothing scheduled, no closed-days note and no placement → remove the row entirely.
            const isEmpty = !anyDay && !noSchool && !section;
            const sql = staffScheduleEnsureSQL() + 'GO\n' + (isEmpty
                ? `DELETE FROM StaffSchedule WHERE ${where}`
                : `IF EXISTS (SELECT 1 FROM StaffSchedule WHERE ${where})
    UPDATE StaffSchedule SET Mon=${esc(mon)},Tue=${esc(tue)},Wed=${esc(wed)},Thu=${esc(thu)},Fri=${esc(fri)},
        NoSchoolDays=${esc(noSchool)},Section=${section ? esc(section) : 'NULL'},SchoolYear=${esc(year)},UpdatedAt=GETDATE() WHERE ${where}
ELSE
    INSERT INTO StaffSchedule (StaffId,WeekStart,SchoolYear,Mon,Tue,Wed,Thu,Fri,NoSchoolDays,Section)
    VALUES (${staffId},${esc(weekStart)},${esc(year)},${esc(mon)},${esc(tue)},${esc(wed)},${esc(thu)},${esc(fri)},${esc(noSchool)},${section ? esc(section) : 'NULL'})`);
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true, cleared: isEmpty });
            // The save has already been answered; refresh the Personnel Activity months this
            // week touches. It cannot fail the schedule save (it logs and moves on).
            personnelSync.onWeekSaved(weekStart);
        });
        return;
    }

    /* GET /api/schedule-coverage?weekStart=YYYY-MM-DD -> { weekStart, rows: [{ Id, StaffId, Room, Mon..Fri }] }
       The week's coverage lines (see COVERAGE_ROOMS). A failed read is an error, never an empty
       list, so a week is not shown as having no coverage when it could not be read. */
    if (req.method === 'GET' && url === '/api/schedule-coverage') {
        if (!checkClassroomAuth(req, res)) return;
        const q = new URL(req.url, 'http://x').searchParams;
        const weekStart = /^\d{4}-\d{2}-\d{2}$/.test(q.get('weekStart') || '') ? q.get('weekStart') : mondayOf(new Date());
        const r = runSQLRows(
            `SELECT Id,StaffId,Room,ISNULL(SubName,'') AS SubName,ISNULL(Mon,'') AS Mon,ISNULL(Tue,'') AS Tue,ISNULL(Wed,'') AS Wed,
                    ISNULL(Thu,'') AS Thu,ISNULL(Fri,'') AS Fri
             FROM StaffScheduleCoverage WHERE WeekStart=${esc(weekStart)} ORDER BY StaffId,Id`,
            staffScheduleCoverageEnsureSQL());
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        return sendJSON(res, 200, { weekStart: weekStart, rows: r.rows });
    }

    /* POST /api/schedule-coverage (centre admin). Three shapes:
         { weekStart, staffId, room }                    create an empty line      -> { success, id }
         { weekStart, subName, room }                    the same, for a sub who is not on staff
         { id, mon, tue, wed, thu, fri }                 set that line's times
         { id, delete: true }                            remove the line
       A line is only ever times in a room. "OFF" and a covering tag make no sense here and are
       dropped; blank means not covering that day. */
    if (req.method === 'POST' && url === '/api/schedule-coverage') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err || !d) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const by = esc(String(actorLabel(req)).slice(0, 100));
            const ensure = staffScheduleCoverageEnsureSQL();
            const id = parseInt(d.id, 10);
            if (d.delete) {
                if (!(id > 0)) return sendJSON(res, 400, { error: 'Which line?' });
                const r = runSQL(ensure + `DELETE FROM StaffScheduleCoverage WHERE Id=${id}`);
                if (!r.ok) return sendJSON(res, 500, { error: r.error });
                if (r.sqlError) return sendJSON(res, 500, { error: 'The database refused this change: ' + r.sqlError });
                return sendJSON(res, 200, { success: true });
            }
            const day = v => { const t = String(v == null ? '' : v).replace(/\s*@.*$/, '').trim(); return /^off$/i.test(t) ? '' : t.slice(0, 40); };
            if (id > 0) {
                const r = runSQL(ensure + `UPDATE StaffScheduleCoverage SET Mon=${esc(day(d.mon))},Tue=${esc(day(d.tue))},Wed=${esc(day(d.wed))},
                    Thu=${esc(day(d.thu))},Fri=${esc(day(d.fri))},UpdatedAt=GETDATE(),UpdatedBy=${by} WHERE Id=${id};
                    SELECT 'COV_UPDATED=' + CAST(@@ROWCOUNT AS VARCHAR(12));`);
                if (!r.ok) return sendJSON(res, 500, { error: r.error });
                if (r.sqlError) return sendJSON(res, 500, { error: 'The database refused this change: ' + r.sqlError });
                if (!/COV_UPDATED=[1-9]/.test(String(r.data || ''))) return sendJSON(res, 404, { error: 'That coverage line no longer exists. Reload the week.' });
                return sendJSON(res, 200, { success: true });
            }
            const weekStart = String(d.weekStart || '').trim();
            let staffId = parseInt(d.staffId, 10);
            const room = String(d.room || '').trim();
            // A sub's typed name: letters, spaces and . ' - only, so nothing odd is stored or shown.
            const subName = String(d.subName == null ? '' : d.subName).replace(/[^A-Za-z\u00C0-\u024F .'\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) return sendJSON(res, 400, { error: 'weekStart must be an ISO date (YYYY-MM-DD)' });
            if (!(staffId > 0)) {
                if (subName.length < 2) return sendJSON(res, 400, { error: 'Pick a staff member or type the sub\u2019s name.' });
                staffId = 0;                                    // a sub: identified by name, not by a staff record
            }
            if (!isCoverageRoom(room)) return sendJSON(res, 400, { error: 'Pick a classroom.' });
            const r = runSQL(ensure + `SET NOCOUNT ON;
                INSERT INTO StaffScheduleCoverage (StaffId,SubName,WeekStart,Room,SchoolYear,Mon,Tue,Wed,Thu,Fri,UpdatedBy)
                VALUES (${staffId},${staffId ? 'NULL' : esc(subName)},${esc(weekStart)},${esc(room)},${esc(resolveSchoolYear(d.schoolYear))},'','','','','',${by});
                SELECT 'COV_NEWID=' + CAST(SCOPE_IDENTITY() AS VARCHAR(12));`);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (r.sqlError) return sendJSON(res, 500, { error: 'The database refused this change: ' + r.sqlError });
            const m = String(r.data || '').match(/COV_NEWID=(\d+)/);
            if (!m) return sendJSON(res, 500, { error: 'The line was not created.' });
            return sendJSON(res, 200, { success: true, id: parseInt(m[1], 10) });
        });
        return;
    }

    /* GET /api/schedule-default -> { rows: [{ StaffId, Mon..Fri, SourceWeek }] }
       (Not under /api/staff-schedule: that prefix belongs to the week's shifts.)
       The saved default schedule. A failed read is an error, never an empty list: an empty
       answer would make the Default schedule button quietly fall back to a stale pattern. */
    if (req.method === 'GET' && url === '/api/schedule-default') {
        if (!checkAuth(req, res)) return;
        const r = runSQLRows(
            `SELECT StaffId,ISNULL(Mon,'') AS Mon,ISNULL(Tue,'') AS Tue,ISNULL(Wed,'') AS Wed,
                    ISNULL(Thu,'') AS Thu,ISNULL(Fri,'') AS Fri,ISNULL(SourceWeek,'') AS SourceWeek,
                    ISNULL(CONVERT(NVARCHAR(16),UpdatedAt,120),'') AS UpdatedAt
             FROM StaffScheduleDefault`,
            staffScheduleDefaultEnsureSQL());
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        return sendJSON(res, 200, { rows: r.rows });
    }

    /* POST /api/schedule-default { sourceWeek, rows: [{ staffId, mon..fri }] }
       Saves those people's usual week (the scheduler's "Update saved schedule"). Centre
       admin. Only the people sent are changed. A coverage tag ("@Infants") is dropped:
       who covered which room is a fact about one day, not part of a usual week. */
    if (req.method === 'POST' && url === '/api/schedule-default') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err || !d || !Array.isArray(d.rows)) return sendJSON(res, 400, { error: 'Invalid JSON' });
            if (!d.rows.length) return sendJSON(res, 400, { error: 'No one to save.' });
            if (d.rows.length > 200) return sendJSON(res, 400, { error: 'Too many rows.' });
            const src = /^\d{4}-\d{2}-\d{2}$/.test(String(d.sourceWeek || '')) ? String(d.sourceWeek) : '';
            const day = v => String(v == null ? '' : v).replace(/\s*@.*$/, '').trim().slice(0, 40);
            const by = esc(String(actorLabel(req)).slice(0, 100));
            let sql = staffScheduleDefaultEnsureSQL();
            let n = 0;
            for (const row of d.rows) {
                const id = parseInt(row && row.staffId, 10);
                if (!(id > 0)) return sendJSON(res, 400, { error: 'Every row needs a staffId.' });
                const v = [day(row.mon), day(row.tue), day(row.wed), day(row.thu), day(row.fri)].map(esc);
                sql += `IF EXISTS (SELECT 1 FROM StaffScheduleDefault WHERE StaffId=${id})
    UPDATE StaffScheduleDefault SET Mon=${v[0]},Tue=${v[1]},Wed=${v[2]},Thu=${v[3]},Fri=${v[4]},SourceWeek=${esc(src)},UpdatedAt=GETDATE(),UpdatedBy=${by} WHERE StaffId=${id}
ELSE
    INSERT INTO StaffScheduleDefault (StaffId,Mon,Tue,Wed,Thu,Fri,SourceWeek,UpdatedBy) VALUES (${id},${v[0]},${v[1]},${v[2]},${v[3]},${v[4]},${esc(src)},${by});
`;
                n++;
            }
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (r.sqlError) return sendJSON(res, 500, { error: 'The database refused this change: ' + r.sqlError });
            return sendJSON(res, 200, { success: true, saved: n });
        });
        return;
    }

    /* POST { fy } recompute every month of that fiscal year's Personnel Activity sheet from
       the saved scheduler weeks. Centre admin only. This is the sheet's "Fill from schedule"
       button; the same code runs automatically each time a scheduler week is saved. */
    if (req.method === 'POST' && url === '/api/personnel-sync') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err || !d) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const fy = parseInt(d.fy, 10);
            if (!(fy >= 2000 && fy <= 2100)) return sendJSON(res, 400, { error: 'Which fiscal year?' });
            const r = personnelSync.syncFy(fy, personnelSync.FY_MONTHS, String(actorLabel(req)).slice(0, 100));
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            return sendJSON(res, 200, { success: true, changed: r.changed, unmatched: r.unmatched || [], note: r.note || '' });
        });
        return;
    }

    /* ── Monthly Personnel Activity Reports (signed by the employee, then an authorised rep) ──
       GET  /api/personnel-reports?staffId=&fy=        the twelve months for one person
       GET  /api/personnel-report?staffId=&fy=&month=  one month in full, and what the caller may do
       GET  /api/personnel-reports-queue?fy=           reports waiting for the caller's countersignature
       POST /api/personnel-report-draft                Sara's hand-entered hours for a month
       POST /api/personnel-report-sign                 { staffId, fy, month, role: 'employee'|'rep', dataUrl }
       Identity is always the sign-in token. A staff member sees and signs their own; an
       administrator can read anyone's; only the authorised representative countersigns. */
    const prFy = q => { const v = parseInt(q.get('fy'), 10); if (v >= 2000 && v <= 2100) return v; const n = new Date(); return n.getMonth() >= 9 ? n.getFullYear() : n.getFullYear() - 1; };
    if (req.method === 'GET' && url === '/api/personnel-reports') {
        const actor = requireActor(req, res);
        if (!actor) return;
        const q = new URLSearchParams(req.url.split('?')[1] || '');
        const asked = parseInt(q.get('staffId') || 0, 10);
        const staffId = (actor.director || actor.admin) ? asked : parseInt(actor.staffId, 10);
        if (!staffId) return sendJSON(res, 400, { error: 'Which staff member?' });
        if (!actorMayTouch(actor, staffId)) return sendJSON(res, 403, { error: 'You can only open your own reports' });
        const out = personnelReports.list(staffId, prFy(q));
        if (!out.ok) return sendJSON(res, out.status || 500, { error: out.error });
        return sendJSON(res, 200, out);
    }
    if (req.method === 'GET' && url === '/api/personnel-report') {
        const actor = requireActor(req, res);
        if (!actor) return;
        const q = new URLSearchParams(req.url.split('?')[1] || '');
        const asked = parseInt(q.get('staffId') || 0, 10);
        const staffId = (actor.director || actor.admin) ? asked : parseInt(actor.staffId, 10);
        const month = parseInt(q.get('month'), 10);
        if (!staffId || !(month >= 1 && month <= 12)) return sendJSON(res, 400, { error: 'Which report?' });
        if (!actorMayTouch(actor, staffId)) return sendJSON(res, 403, { error: 'You can only open your own reports' });
        const out = personnelReports.detail(staffId, prFy(q), month);
        if (!out.ok) return sendJSON(res, out.status || 500, { error: out.error });
        const me = actor.staffId ? personnelReports.who(actor.staffId) : { login: '', name: '' };
        const st = out.summary.status;
        const isSelf = !!actor.staffId && String(actor.staffId) === String(staffId);
        out.can = {
            signEmployee: isSelf && st === 'ready',
            signRep: !!actor.staffId && st === 'awaitRep' && personnelReports.mayCountersign(me.login, out.subjectLogin, actor.staffId, staffId),
            /* Any report may be corrected by hand until the employee signs it — the
               schedule is a good first guess, not the last word, and the person who
               worked the month is the one who knows. Signing is what closes it. */
            edit: st !== 'complete' && st !== 'awaitRep' && (isSelf || actor.admin),
            isSelf: isSelf
        };
        delete out.subjectLogin;
        return sendJSON(res, 200, out);
    }
    if (req.method === 'GET' && url === '/api/personnel-reports-queue') {
        const actor = requireActor(req, res);
        if (!actor) return;
        const q = new URLSearchParams(req.url.split('?')[1] || '');
        const me = actor.staffId ? personnelReports.who(actor.staffId) : { login: '', name: '' };
        const out = personnelReports.queue(actor, me.login, prFy(q));
        if (!out.ok) return sendJSON(res, out.status || 500, { error: out.error });
        return sendJSON(res, 200, out);
    }
    if (req.method === 'POST' && url === '/api/personnel-report-draft') {
        const actor = requireActor(req, res);
        if (!actor) return;
        return readBody(req, (err, d) => {
            if (err || !d) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const me = actor.staffId ? personnelReports.who(actor.staffId) : { login: '', name: '' };
            const out = personnelReports.saveDraft(actor, me.login, d);
            return sendJSON(res, out.status, out.body);
        });
    }
    if (req.method === 'POST' && url === '/api/personnel-report-sign') {
        const actor = requireActor(req, res);
        if (!actor) return;
        return readBody(req, (err, d) => {
            if (err || !d) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const me = actor.staffId ? personnelReports.who(actor.staffId) : { login: '', name: '' };
            const out = personnelReports.sign(actor, me.login, me.name, d);
            return sendJSON(res, out.status, out.body);
        });
    }

    // GET Silver self-assessment records (internal - protected)
    if (req.method === 'GET' && url === '/api/silver-assessments') {
        if (!checkAuth(req, res)) return;
        const sql = silverAssessmentEnsureSQL() + 'GO\n'
            + `SELECT Id,${txCol('RoomNumber')},${txCol('Instrument')},${txCol('CompletedDate')},${txCol('UploadedDate')},${txCol('EvidenceLink')},${txCol('Notes')} FROM SilverSelfAssessments`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = r.data.trim().split('\n')
            .filter(l => /^\s*\d+\s*\|/.test(l))
            .map(l => {
                const v = l.split('|').map(x => x.trim());
                return {
                    Id: v[0], RoomNumber: txDecode(v[1]), Instrument: txDecode(v[2]),
                    CompletedDate: txDecode(v[3]), UploadedDate: txDecode(v[4]),
                    EvidenceLink: txDecode(v[5]), Notes: txDecode(v[6])
                };
            });
        return sendJSON(res, 200, rows);
    }

    // POST record or clear a Silver self-assessment (internal - protected)
    if (req.method === 'POST' && url === '/api/silver-assessments') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const room = String(d.roomNumber || '').trim();
            const instrument = String(d.instrument || '').trim();
            if (!room || !instrument) return sendJSON(res, 400, { error: 'roomNumber and instrument are required' });

            const completed = String(d.completedDate || '').trim();
            const uploaded = String(d.uploadedDate || '').trim();
            const link = String(d.evidenceLink || '').trim();
            const notes = String(d.notes || '').trim();
            const isEmpty = !completed && !uploaded && !link && !notes;

            const where = `RoomNumber=${esc(room)} AND Instrument=${esc(instrument)}`;
            const sql = silverAssessmentEnsureSQL() + 'GO\n' + (isEmpty
                ? `DELETE FROM SilverSelfAssessments WHERE ${where}`
                : `IF EXISTS (SELECT 1 FROM SilverSelfAssessments WHERE ${where})
    UPDATE SilverSelfAssessments SET CompletedDate=${esc(completed)},UploadedDate=${esc(uploaded)},EvidenceLink=${esc(link)},Notes=${esc(notes)},UpdatedAt=GETDATE() WHERE ${where}
ELSE
    INSERT INTO SilverSelfAssessments (RoomNumber,Instrument,CompletedDate,UploadedDate,EvidenceLink,Notes) VALUES (${esc(room)},${esc(instrument)},${esc(completed)},${esc(uploaded)},${esc(link)},${esc(notes)})`);
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true, cleared: isEmpty });
        });
        return;
    }

    // GET PAS worksheet answers (internal - protected)
    // Returns every saved worksheet. The pages need the full set anyway to show
    // which classrooms have been completed, and the row count is small.
    if (req.method === 'GET' && url === '/api/pas-worksheets') {
        const actor = requireActor(req, res);
        if (!actor) return;
        /* Read through the JSON transport. A worksheet payload is comfortably over
           256 characters — the teaching staff sheet alone carries about twenty
           fields per person for four people — so under the old pipe-delimited read
           every payload came back truncated, failed to parse, and was served as {}.
           Saving worked; loading returned an empty sheet, on every machine
           including the one that typed it. */
        const r = runSQLRows(
            `SELECT Id, WorksheetKey, ScopeKey, Payload, UpdatedBy,
                    CONVERT(NVARCHAR(20), UpdatedAt, 120) AS UpdatedAt
             FROM PasWorksheets`,
            pasWorksheetEnsureSQL() + 'GO\n');
        if (!r.ok) return sendJSON(res, 500, { error: r.error });

        /* A staff member receives only the worksheets that are about them: their
           self-appraisal, their 90-day review, their observation. The programme
           worksheets and the classroom sheets are the director's, and a colleague's
           appraisal is nobody else's business at all.

           Filtered here rather than in the WHERE clause because the scope is parsed
           rather than matched — "staff7" must not also mean "staff71" — and because
           the chunked JSON read above is the one thing on this endpoint that has
           already broken once. Nothing filtered out leaves the server. */
        const visible = (actor.director || actor.admin)
            ? r.rows
            : r.rows.filter(row => pasScopeStaffId(row.ScopeKey) === parseInt(actor.staffId, 10));

        const rows = visible.map(row => {
            let payload = {};
            // Keep a single unparseable row from emptying the whole worksheet set,
            // but say so rather than passing off {} as the saved answers.
            let bad = false;
            try { payload = row.Payload ? JSON.parse(row.Payload) : {}; }
            catch (e) { bad = true; }
            return {
                Id: String(row.Id), WorksheetKey: row.WorksheetKey || '',
                ScopeKey: row.ScopeKey || '', Payload: payload,
                UpdatedBy: row.UpdatedBy || '', UpdatedAt: row.UpdatedAt || '',
                unreadable: bad || undefined
            };
        });
        return sendJSON(res, 200, rows);
    }

    // POST save or clear one PAS worksheet (internal - protected)
    // An empty payload deletes the row, which is what the pages' "clear" action
    // means; that keeps "no row" as the single meaning of not started.
    if (req.method === 'POST' && url === '/api/pas-worksheets') {
        const actor = requireActor(req, res);
        if (!actor) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const worksheet = String(d.worksheet || '').trim();
            if (!worksheet || worksheet.length > 60) return sendJSON(res, 400, { error: 'worksheet key required, max 60 chars' });
            const scope = String(d.scope || '').trim().slice(0, 60);

            /* A staff member may only write a worksheet scoped to themselves. That
               rules out the programme worksheets and the classroom sheets, which
               have no person in their scope, as well as anything belonging to a
               colleague.

               Worth being explicit about the empty scope: a blank one is the PAS
               self-assessment for the whole centre, so without this check a staff
               member saving their own appraisal under a mistyped key could
               overwrite the submission the centre is assessed on. */
            if (!actor.director && !actor.admin
                && pasScopeStaffId(scope) !== parseInt(actor.staffId, 10)) {
                return sendJSON(res, 403, {
                    error: 'You can only save your own forms. This one belongs to the centre '
                         + 'or to someone else, so Megan needs to fill it in.'
                });
            }

            const payloadObj = d.payload && typeof d.payload === 'object' ? d.payload : null;
            const hasAnswers = payloadObj && Object.keys(payloadObj).some(k => {
                const v = payloadObj[k];
                return v !== '' && v !== false && v !== null && v !== undefined;
            });
            const where = `WorksheetKey=${esc(worksheet)} AND ScopeKey=${esc(scope)}`;

            if (!hasAnswers) {
                const r0 = runSQL(pasWorksheetEnsureSQL() + 'GO\n' + `DELETE FROM PasWorksheets WHERE ${where}`);
                if (!r0.ok) return sendJSON(res, 500, { error: r0.error });
                return sendJSON(res, 200, { success: true, cleared: true });
            }

            const payload = JSON.stringify(payloadObj);
            const by = String(d.updatedBy || '').trim();
            const sql = pasWorksheetEnsureSQL() + 'GO\n'
                + `IF EXISTS (SELECT 1 FROM PasWorksheets WHERE ${where})
    UPDATE PasWorksheets SET Payload=${esc(payload)},UpdatedBy=${esc(by)},UpdatedAt=GETDATE() WHERE ${where}
ELSE
    INSERT INTO PasWorksheets (WorksheetKey,ScopeKey,Payload,UpdatedBy) VALUES (${esc(worksheet)},${esc(scope)},${esc(payload)},${esc(by)})`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // GET site-level settings (internal - protected)
    // Facts that span school years live here rather than in ProgramCompliance,
    // which is keyed per year. First use is the DCFS license.
    if (req.method === 'GET' && url === '/api/site-settings') {
        if (!checkAuth(req, res)) return;
        const sql = siteSettingsEnsureSQL()
            + `SELECT SettingKey,${txCol('SettingValue')} FROM SiteSettings`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const data = {};
        r.data.trim().split('\n')
            .filter(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()))
            .forEach(l => {
                const i = l.indexOf('|');
                if (i === -1) return;
                const k = l.slice(0, i).trim();
                if (k) data[k] = txDecode(l.slice(i + 1).trim());
            });
        return sendJSON(res, 200, data);
    }

    // POST save one site-level setting (internal - protected)
    if (req.method === 'POST' && url === '/api/site-settings') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const key = String(d.key || '').trim();
            if (!key || key.length > 60) return sendJSON(res, 400, { error: 'Key required, max 60 chars' });
            const sql = siteSettingsEnsureSQL()
                + `IF EXISTS (SELECT 1 FROM SiteSettings WHERE SettingKey=${esc(key)})
    UPDATE SiteSettings SET SettingValue=${esc(String(d.value == null ? '' : d.value))},UpdatedAt=GETDATE() WHERE SettingKey=${esc(key)}
ELSE
    INSERT INTO SiteSettings (SettingKey,SettingValue) VALUES (${esc(key)},${esc(String(d.value == null ? '' : d.value))})`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // POST save program compliance field (internal - protected)
    if (req.method === 'POST' && url === '/api/compliance') {
        if (!checkAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const { year, field, value } = d;
            if (!year || !field) return sendJSON(res, 400, { error: 'Year and field required' });
            // A key longer than the column would be silently truncated and could then
            // collide with another item's key under the unique constraint.
            if (String(field).length > COMPLIANCE_FIELD_NAME_MAX) {
                return sendJSON(res, 400, { error: 'Field name exceeds ' + COMPLIANCE_FIELD_NAME_MAX + ' characters' });
            }
            const sql = complianceEnsureSQL()
                + `IF EXISTS (SELECT 1 FROM ProgramCompliance WHERE SchoolYear=${esc(year)} AND FieldName=${esc(field)})
                    UPDATE ProgramCompliance SET FieldValue=${esc(String(value))},UpdatedAt=GETDATE() WHERE SchoolYear=${esc(year)} AND FieldName=${esc(field)}
                ELSE
                    INSERT INTO ProgramCompliance (SchoolYear,FieldName,FieldValue) VALUES (${esc(year)},${esc(field)},${esc(String(value))})`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // PUT ISBE tracking field (internal - protected; kiosk may tick a child's box)
    if (req.method === 'PUT' && url === '/api/isbe-tracking') {
        if (!checkClassroomAuth(req, res)) return;
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const { studentId, field, value } = d;
            // Whitelist is the schema list itself, so a new checklist column is
            // writable as soon as it is declared (and never writable if it isn't).
            if (!ISBE_TRACKING_COLUMNS.includes(field)) return sendJSON(res, 400, { error: 'Invalid field' });
            const year = resolveSchoolYear(d.year);
            const sql = isbeTrackingEnsureSQL()
                + `IF EXISTS (SELECT 1 FROM ISBETracking WHERE StudentId=${parseInt(studentId)} AND SchoolYear=${esc(year)})
                UPDATE ISBETracking SET ${field}=${value?1:0} WHERE StudentId=${parseInt(studentId)} AND SchoolYear=${esc(year)}
            ELSE
                INSERT INTO ISBETracking (StudentId,SchoolYear,${field}) VALUES (${parseInt(studentId)},${esc(year)},${value?1:0})`;
            const r = runSQL(sql);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    // POST recalculate all F/R/P values (internal - protected)
    if (req.method === 'POST' && url === '/api/recalculate-frp') {
        if (!checkAuth(req, res)) return;
        // Same rule and same date-based year as an individual save (see frpSqlCase).
        const yr = frpYear();
        console.log(`[FRP] bulk recalculate using ${yr}-${yr + 1} thresholds`);
        const sql = `UPDATE rptMasterEnrollment SET F_R_P_Food = ${frpSqlCase()}
            WHERE Active = 'Yes' OR Active = 'YES'`;
        const r = runSQL(sql);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        sendJSON(res, 200, { success: true, message: `All F/R/P values recalculated using ${yr}-${yr + 1} thresholds` });
        return;
    }

    /* POST one child's weighted-eligibility PDF. Missing pills call this route so staff
       can create the existing automated form in place instead of running a bulk refresh.
       Create-only by default: if a PDF already exists, seedWeightedEligibilityDoc indexes
       that copy and returns it without replacing possible handwritten/compliance work. */
    const weightedOne = url.match(/^\/api\/weighted-eligibility\/(\d+)$/);
    if (req.method === 'POST' && weightedOne) {
        /* ?rebuild=1 replaces the child's form with one built from the current records
           (the old PDF is archived, not deleted). Centre admin only, because it changes
           a compliance document; plain creation stays open to classroom staff. */
        const rebuild = new URLSearchParams(req.url.split('?')[1] || '').get('rebuild') === '1';
        if (rebuild ? !checkAuth(req, res) : !checkClassroomAuth(req, res)) return;
        const studentId = parseInt(weightedOne[1], 10);
        let out;
        try { out = seedWeightedEligibilityDoc(studentId, { overwrite: rebuild }); }
        catch (e) { out = { ok: false, error: e.message }; }
        if (!out || !out.ok) {
            return sendJSON(res, 500, {
                error: (out && out.error) || 'Could not create the weighted eligibility form.',
                relPath: out && out.rel || undefined
            });
        }
        return sendJSON(res, 200, {
            success: true,
            created: !out.skipped,
            // The total printed on the new form, so the page can say what it now scores
            // (and flag it if that differs from what the records column predicted).
            total: typeof out.total === 'number' ? out.total : null,
            relPath: out.rel,
            name: out.name || path.basename(out.path || out.rel || 'Weighted Eligibility.pdf')
        });
    }

    /* POST one-time backfill: a folder for every currently-enrolled child, each with a
       pre-filled weighted-eligibility form in it (internal - protected).

       New enrollments get their folder and universal PDF automatically. This route
       catches up children already enrolled and, in refresh mode, safely rebuilds every
       active child's canonical PDF before archiving the superseded copies. Unchecked or
       unrecorded criteria display 0 points, matching the waiting-list score.

       Idempotent: seedWeightedEligibilityDoc skips a child who already has a weighted-
       eligibility file, so running this twice does not duplicate anything. */
    if (req.method === 'POST' && url === '/api/backfill-child-folders') {
        if (!checkAuth(req, res)) return;
        // ?overwrite=1 regenerates each child's weighted-eligibility form with the current
        // scoring, replacing a stale one, rather than skipping children who already have one.
        const overwrite = new URLSearchParams(req.url.split('?')[1] || '').get('overwrite') === '1';
        const list = runSQLRows(
            `SELECT Id FROM rptMasterEnrollment WHERE Active='Yes' OR Active='YES' ORDER BY Id`);
        if (!list.ok) return sendJSON(res, 500, { error: list.error });
        const ids = list.rows.map(r => parseInt(r.Id)).filter(Boolean);
        let created = 0, skipped = 0, failed = 0, archived = 0;
        const errors = [], archiveWarnings = [];
        for (const id of ids) {
            let out;
            try { out = seedWeightedEligibilityDoc(id, { overwrite: overwrite }); }
            catch (e) { out = { ok: false, error: e.message }; }
            if (out && out.ok && out.skipped) skipped++;
            else if (out && out.ok) {
                created++;
                archived += parseInt(out.archived, 10) || 0;
                if (out.archiveWarnings && out.archiveWarnings.length && archiveWarnings.length < 10) {
                    archiveWarnings.push('#' + id + ': ' + out.archiveWarnings.join('; '));
                }
            } else { failed++; if (errors.length < 10) errors.push('WE #' + id + ': ' + (out && out.error || 'unknown')); }
        }
        console.log(`[BACKFILL] overwrite=${overwrite} children=${ids.length} WE(created=${created} skipped=${skipped} archived=${archived} failed=${failed})`);
        return sendJSON(res, 200, {
            success: true, total: ids.length,
            created, skipped, archived, failed,
            errors: errors.length ? errors : undefined,
            archiveWarnings: archiveWarnings.length ? archiveWarnings : undefined,
            message: `${ids.length} enrolled children. `
                + `Weighted Eligibility: ${created} ${overwrite ? 'rebuilt' : 'new'}, ${skipped} already current, ${archived} archived, ${failed} failed.`
        });
    }

    /* POST recalculate the stored waiting-list Score for every pending pre-enrollment
       row, using the current scoring rules (internal - protected). The Score is written
       at submit time, so changing the rules leaves existing rows stale until this runs.
       Uses the SAME scoreWeightedTotal as the weighted eligibility form, mapping each
       PreEnrollment row into the intake shape the scorer reads, so the waiting list and
       the forms rank on identical logic. */
    if (req.method === 'POST' && url === '/api/rescore-waitlist') {
        if (!checkAuth(req, res)) return;
        const rows = runSQLRows(
            `SELECT Id, ISNULL(Homeless,'') AS Homeless, ISNULL(FosterAdopted,'') AS FosterAdopted, ISNULL(IEP,'') AS IEP,
                    ISNULL(EarlyIntervention,'') AS EarlyIntervention, ISNULL(AbuseHistory,'') AS AbuseHistory, ISNULL(MentalIllness,'') AS MentalIllness,
                    ISNULL(DcfsInvolvement,'') AS DcfsInvolvement, ISNULL(SubstanceAbuse,'') AS SubstanceAbuse, ISNULL(CaregiverOther,'') AS CaregiverOther,
                    ISNULL(FamilyDeath,'') AS FamilyDeath, ISNULL(LowBirthWeight,'') AS LowBirthWeight, ISNULL(ParentIncarcerated,'') AS ParentIncarcerated,
                    ISNULL(TeenParent,'') AS TeenParent, ISNULL(NoHSDiploma,'') AS NoHSDiploma, ISNULL(BornOutsideUS,'') AS BornOutsideUS,
                    ISNULL(NonEnglishHome,'') AS NonEnglishHome, ISNULL(ActiveMilitary,'') AS ActiveMilitary, ISNULL(LivingSituation,'') AS LivingSituation,
                    ISNULL(HouseholdIncome,'') AS HouseholdIncome, ISNULL(CAST(HouseholdSize AS NVARCHAR),'') AS HouseholdSize, ISNULL(PublicBenefits,'') AS PublicBenefits,
                    ISNULL(City,'') AS City, ISNULL(BrightpointSubsidy,'') AS BrightpointSubsidy, ISNULL(PriorEarlyLearning,'') AS PriorEarlyLearning,
                    ISNULL(ScreeningDelayNoEi,'') AS ScreeningDelayNoEi, ISNULL(ParentEll,'') AS ParentEll, ISNULL(IncomeBelow50Fpl,'') AS IncomeBelow50Fpl
             FROM PreEnrollment WHERE ISNULL(WaitlistStatus,'Pending') NOT IN ('Enrolled','Declined')`);
        if (!rows.ok) return sendJSON(res, 500, { error: rows.error });
        let updated = 0, failed = 0;
        for (const r of rows.rows) {
            // The scorer reads intake (i) with an enrollment (e) fallback; a waitlist row
            // has no enrollment record, so pass it as the intake and an empty enroll.
            const score = scoreWeightedTotal(r, {});
            const u = runSQL(`UPDATE PreEnrollment SET Score=${parseInt(score) || 0} WHERE Id=${parseInt(r.Id)}`);
            if (u.ok) updated++; else failed++;
        }
        console.log(`[RESCORE] waitlist rows=${rows.rows.length} updated=${updated} failed=${failed}`);
        return sendJSON(res, 200, {
            success: true, total: rows.rows.length, updated, failed,
            message: `${rows.rows.length} waiting-list children: ${updated} re-scored, ${failed} failed.`
        });
    }

    /* GET the weighted-eligibility points for every active child, for the Weighted
       Eligibility list and the badges on the Room Roster.
         { children: [ { id, points, scored, source } ] }
       Scored with the SAME scoreWeightedTotal the waiting list and the filed PDF use,
       from the child's pre-enrollment intake (matched exactly as childRecordsForSeed
       does: PreEnrollmentId, then name + DOB, then name) with the enrollment row as
       fallback. `scored` is false when no intake was found: the points would then rest
       on the few enrollment-row fields alone, so the page shows no score rather than a
       low one that only looks real. One query for every child, not two per child. */
    if (req.method === 'GET' && url === '/api/weighted-eligibility-scores') {
        if (!checkClassroomAuth(req, res)) return;
        // The query is shared with the family record's answer prefill (weightedSourceSql),
        // so the score and the family record read the same records the same way.
        const r = runSQLRows(weightedSourceSql(`e.Active='Yes' OR e.Active='YES'`), parentInterviewEnsureSQL() + 'GO\n');
        if (!r.ok) return sendJSON(res, 500, { error: 'Could not read the eligibility data: ' + r.error });

        /* The child's filed Weighted Eligibility form is the score of record: it was
           made from the pre-enrollment answers, or for children enrolled before that
           form existed, from what the centre recorded at the time. Its printed total is
           used first; the live pre-enrollment calculation is the fallback for a child
           whose form cannot be read (a scan with no text, say). Newest form per child. */
        const forms = runSQLRows(
            `SELECT StudentId, RelPath FROM (
                 SELECT StudentId, RelPath, ROW_NUMBER() OVER (PARTITION BY StudentId ORDER BY UploadedAt DESC, Id DESC) AS rn
                 FROM ChildFiles WHERE FormField='WeightedEligibility'
             ) x WHERE rn = 1`, childFileEnsureSQL());
        if (!forms.ok) return sendJSON(res, 500, { error: 'Could not read the Weighted Eligibility forms: ' + forms.error });
        const formByChild = {};
        forms.rows.forEach(f => { formByChild[String(parseInt(f.StudentId, 10))] = String(f.RelPath || ''); });
        const root = findDocRoot();

        // Scores come from the application, enrollment row and Parent Interview only. The
        // family record's risk answers (ChildRiskFactors) are not read (Dec 2026).
        const children = r.rows.map(row => {
            const id = String(row.Id);
            const rel = formByChild[id] || '';
            const full = rel && root ? path.resolve(root, rel) : '';
            // Only read inside the document library, whatever the stored path says.
            const inside = full && full.toLowerCase().startsWith((path.resolve(root) + path.sep).toLowerCase());
            const fromForm = inside ? weightedScoreFromForm(full) : null;
            const src = weightedSourcesFromRow(row);
            const hasIntake = src.hasIntake;
            const intake = src.intake;
            const enroll = src.enroll;
            const interview = src.interview;
            const hasInterview = src.hasInterview;
            /* What the records support today: pre-enrollment, then enrollment, then the
               Parent Interview, exactly as a rebuilt form would score. Shown beside the
               filed total so staff can see where rebuilding would change it. */
            const fromRecords = (hasIntake || hasInterview) ? scoreWeightedTotal(intake, enroll, interview) : null;
            const points = fromForm != null ? fromForm : fromRecords;
            return {
                id: id, scored: points != null, points: points,
                source: fromForm != null ? 'form' : (fromRecords != null ? 'records' : 'none'),
                formOnFile: !!rel, formUnreadable: !!rel && fromForm == null,
                recordsPoints: scoreWeightedTotal(intake, enroll, interview),
                hasIntake: hasIntake, hasInterview: hasInterview
            };
        });
        return sendJSON(res, 200, { children: children });
    }

    /* GET each child's weighted-eligibility file path (internal - protected).
       Returns { files: { <studentId>: <relPath> } } for children that have one on disk.
       Semantic ChildFiles rows are preferred across school years because this is one
       enrollment document per child. A filesystem fallback discovers and idempotently
       indexes older files from before ChildFiles metadata existed. */
    if (req.method === 'GET' && url === '/api/weighted-eligibility-files') {
        if (!checkClassroomAuth(req, res)) return;
        const DOC_ROOT = findDocRoot();
        if (!DOC_ROOT) return sendJSON(res, 200, { files: {} });
        // Cached: this walks every child folder (two readdirSync each) and sits in the
        // roster's init fetch, so it gates first paint. invalidateDocCache() on any
        // filing clears it, so a newly saved weighted-eligibility form still shows up.
        const cached = docCacheGet('weighted');
        if (cached !== undefined) return sendJSON(res, 200, { files: cached });
        const files = {};
        const rootPath = path.resolve(DOC_ROOT);
        const insideRoot = full => {
            const resolved = path.resolve(full);
            return resolved.toLowerCase().startsWith((rootPath + path.sep).toLowerCase());
        };

        // Prefer semantic ChildFiles rows. They identify what a document is without
        // relying on its display filename and are the source a future exporter can use.
        const indexed = runSQLRows(
            `SELECT Id,StudentId,RelPath FROM ChildFiles
             WHERE FormField='WeightedEligibility' AND Kind='generated'
             ORDER BY UploadedAt DESC,Id DESC`,
            childFileEnsureSQL());
        if (indexed.ok) {
            indexed.rows.forEach(row => {
                const id = String(parseInt(row.StudentId, 10) || '');
                const rel = String(row.RelPath || '').replace(/\\/g, '/');
                const full = path.resolve(DOC_ROOT, rel);
                if (id && !files[id] && rel && insideRoot(full) && fs.existsSync(full)) files[id] = rel;
            });
        }

        // Compatibility fallback for PDFs created before semantic indexing existed.
        // Discovery idempotently adds the semantic ChildFiles row and current tracking
        // tick without replacing or moving the physical legacy document.
        const base = path.join(DOC_ROOT, CHILD_FILES_ROOT_FOLDER);
        let dirs = [];
        try { dirs = fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory()); } catch (e) { /* no legacy tree */ }
        const findForm = dir => {
            const scan = p => {
                try {
                    const hits = fs.readdirSync(p)
                        .filter(n => /weighted eligibility/i.test(n) && /\.pdf$/i.test(n))
                        .map(n => path.join(p, n))
                        .sort((a, b) => {
                            const mt = fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
                            return mt || b.localeCompare(a);
                        });
                    return hits[0] || null;
                } catch (e) { return null; }
            };
            return scan(path.join(dir, 'Administrative')) || scan(dir);
        };
        dirs.forEach(d => {
            const m = d.name.match(/ - (\d+)$/);
            if (!m || files[m[1]]) return;
            const full = findForm(path.join(base, d.name));
            if (full) {
                const migrated = indexWeightedEligibilityDoc(parseInt(m[1], 10), full);
                files[m[1]] = migrated.ok
                    ? migrated.rel
                    : path.relative(DOC_ROOT, full).replace(/\\/g, '/');
            }
        });
        docCacheSet('weighted', files);
        return sendJSON(res, 200, { files: files });
    }

    /* GET a read-only audit of the per-child document folders (internal - protected).
       For each active child, reports whether their "Child Files/<child>" folder exists
       and whether a weighted-eligibility document is present (in the Administrative
       subfolder, or loose in the child folder for pre-split seeds). Used to confirm the
       backfill landed on disk and, ongoing, to spot a child missing their folder. */
    if (req.method === 'GET' && url === '/api/child-folder-audit') {
        if (!checkAuth(req, res)) return;
        const DOC_ROOT = findDocRoot();
        if (!DOC_ROOT) return sendJSON(res, 500, { error: 'The document library is not reachable from the server.' });
        const list = runSQLRows(
            `SELECT Id, ISNULL(Last_Name,'') AS Last_Name, ISNULL(First_Name,'') AS First_Name
             FROM rptMasterEnrollment WHERE Active='Yes' OR Active='YES' ORDER BY Id`);
        if (!list.ok) return sendJSON(res, 500, { error: list.error });
        const base = path.join(DOC_ROOT, CHILD_FILES_ROOT_FOLDER);
        // One directory read of the whole Child Files tree, matched to children by the
        // trailing " - <Id>" suffix (the same key childFolder uses).
        let dirs = [];
        try { dirs = fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory()); } catch (e) { /* base missing */ }
        const hasWeighted = dir => {
            const check = p => { try { return fs.readdirSync(p).some(n => /weighted eligibility/i.test(n)); } catch (e) { return false; } };
            return check(path.join(dir, 'Administrative')) || check(dir);
        };
        let withFolder = 0, withForm = 0;
        const missing = [];
        list.rows.forEach(c => {
            const id = parseInt(c.Id);
            const match = dirs.find(d => d.name.endsWith(' - ' + id));
            const name = (c.Last_Name + ', ' + c.First_Name).trim() || ('Student ' + id);
            if (!match) { missing.push({ id, name, issue: 'no folder' }); return; }
            withFolder++;
            if (hasWeighted(path.join(base, match.name))) withForm++;
            else missing.push({ id, name, issue: 'folder but no weighted eligibility form' });
        });
        return sendJSON(res, 200, {
            success: true, activeChildren: list.rows.length, withFolder, withWeightedForm: withForm,
            missing: missing,
            message: `${list.rows.length} active children: ${withFolder} have a folder, ${withForm} have a weighted eligibility form, ${missing.length} need attention.`
        });
    }

    // GET management reports (internal - protected)
    if (req.method === 'GET' && url === '/api/reports') {
        /* The Attendance page (Enrollment Management) reads only the room-by-room
           attendance sections. An OPERATIONS staff member (OPS_LOGINS: Keyona, Paige,
           Tara) sees that card, so they may read THOSE sections and nothing else here:
           no incomes, benefits, CCAP or parent contact sections, which stay centre-admin
           only. Everyone else still needs checkAuth, exactly as before. */
        const OPS_REPORT_SECTIONS = ['byRoomDaily', 'actualRoster', 'projectedAttendance',
            'projRooms', 'enrolledChildren', 'waitlistChildren'];
        const askedFor = (new URLSearchParams(req.url.split('?')[1] || '').get('only') || '')
            .split(',').map(s => s.trim()).filter(Boolean);
        const opsAttendanceOnly = askedFor.length && askedFor.every(s => OPS_REPORT_SECTIONS.includes(s))
            && staffIdIsOps(readSession(req.headers['x-staff-token']));
        if (!opsAttendanceOnly && !checkAuth(req, res)) return;
        /* Rooms display youngest→oldest, which is NOT RoomNumber order: the
           "2 & 3 Year Olds" room (RoomNumber 7) is younger than "Pre-School"
           (RoomNumber 6), so it must sort BEFORE it. roomAgeOrderSql() gives an explicit
           age-ladder position (1,2,3,4,5,7,6 then 8), shared with the room roster and the
           projection so every room-ordered view agrees. Here the table is aliased r.
           Renumbering the rooms was avoided because RoomNumber is the join key used across
           enrollment/benefits/projection. */
        const ROOM_AGE_ORDER = roomAgeOrderSql('r.RoomNumber');
        const queries = {
            byRoom:        `SELECT r.Room, COUNT(*) AS Total, SUM(CASE WHEN e.Active='Yes' OR e.Active='YES' THEN 1 ELSE 0 END) AS Active FROM rptMasterEnrollment e LEFT JOIN dimClassrooms r ON e.RoomNumber=r.RoomNumber GROUP BY r.Room ORDER BY r.Room`,
            // Columns: [Room, DCFSCapacity, Mon, Tue, Wed, Thu, Fri, Type, PfaPi].
            // Type is the room's program (PI / PFA / INCCRA / n/a). PfaPi is the count of
            // active PI or PFA children in the room, so the sidebar can flag a PI/PFA child
            // sitting in an INCCRA room (green when the room itself is PI/PFA, red otherwise).
            byRoomDaily:   `SELECT r.Room, r.DCFSCapacity, SUM(CASE WHEN e.Monday=1 AND (e.Active='Yes' OR e.Active='YES') THEN 1 ELSE 0 END) AS Mon, SUM(CASE WHEN e.Tuesday=1 AND (e.Active='Yes' OR e.Active='YES') THEN 1 ELSE 0 END) AS Tue, SUM(CASE WHEN e.Wednesday=1 AND (e.Active='Yes' OR e.Active='YES') THEN 1 ELSE 0 END) AS Wed, SUM(CASE WHEN e.Thursday=1 AND (e.Active='Yes' OR e.Active='YES') THEN 1 ELSE 0 END) AS Thu, SUM(CASE WHEN e.Friday=1 AND (e.Active='Yes' OR e.Active='YES') THEN 1 ELSE 0 END) AS Fri, ISNULL(r.Type,'') AS Type, SUM(CASE WHEN (e.Active='Yes' OR e.Active='YES') AND (e.PFA_PI_na='PI' OR e.PFA_PI_na='PFA') THEN 1 ELSE 0 END) AS PfaPi FROM rptMasterEnrollment e LEFT JOIN dimClassrooms r ON e.RoomNumber=r.RoomNumber WHERE e.Active='Yes' OR e.Active='YES' GROUP BY r.Room, r.DCFSCapacity, r.RoomNumber, r.Type ORDER BY ${ROOM_AGE_ORDER}`,
            byProgram:     `SELECT ISNULL(PFA_PI_na,'Unknown') AS ProgramType, COUNT(*) AS Total FROM rptMasterEnrollment WHERE Active='Yes' OR Active='YES' GROUP BY PFA_PI_na`,
            byFood:        `SELECT ISNULL(F_R_P_Food,'Unknown') AS FoodProgram, COUNT(*) AS Total FROM rptMasterEnrollment WHERE Active='Yes' OR Active='YES' GROUP BY F_R_P_Food`,
            byPayType:     `SELECT ISNULL(Category,'Unknown') AS PayType, COUNT(*) AS Total FROM rptMasterEnrollment WHERE Active='Yes' OR Active='YES' GROUP BY Category`,
            // CCAP is a pay type, counted under byPayType (Category), not a public benefit.
            benefits:      `SELECT SUM(CASE WHEN PublicBenefits LIKE '%WIC%' THEN 1 ELSE 0 END) AS WIC, SUM(CASE WHEN PublicBenefits LIKE '%Medicaid%' THEN 1 ELSE 0 END) AS Medicaid, SUM(CASE WHEN PublicBenefits LIKE '%SNAP%' THEN 1 ELSE 0 END) AS SNAP, SUM(CASE WHEN PublicBenefits LIKE '%TANF%' THEN 1 ELSE 0 END) AS TANF FROM rptMasterEnrollment WHERE Active='Yes' OR Active='YES'`,
            incomeProof:   `SELECT SUM(CASE WHEN ISNULL(ProofOfIncomeUploaded,0)=1 THEN 1 ELSE 0 END) AS Uploaded, SUM(CASE WHEN ISNULL(ProofOfIncomeUploaded,0)=0 THEN 1 ELSE 0 END) AS Missing FROM rptMasterEnrollment WHERE (Active='Yes' OR Active='YES') AND (PFA_PI_na='PFA' OR PFA_PI_na='PI')`,
            flags:         `SELECT SUM(CASE WHEN IEP='Yes' OR IEP='YES' THEN 1 ELSE 0 END) AS IEP, SUM(CASE WHEN Military='Yes' OR Military='YES' THEN 1 ELSE 0 END) AS Military FROM rptMasterEnrollment WHERE Active='Yes' OR Active='YES'`,
            waitlistSummary: `SELECT AgeGroup, COUNT(*) AS Total, AVG(CAST(Score AS FLOAT)) AS AvgScore FROM PreEnrollment WHERE WaitlistStatus NOT IN ('Enrolled','Declined') GROUP BY AgeGroup`,
            ccapEligible:  `SELECT e.First_Name,e.Last_Name,r.Room,ISNULL(e.HouseholdIncome,'') AS HouseholdIncome,ISNULL(CAST(e.HouseholdSize AS NVARCHAR),'') AS HouseholdSize,ISNULL(p.FirstName+' '+p.LastName,'') AS ParentName,ISNULL(p.Phone,'') AS ParentPhone FROM rptMasterEnrollment e LEFT JOIN dimClassrooms r ON e.RoomNumber=r.RoomNumber LEFT JOIN (SELECT ChildName,FirstName,LastName,Phone,ROW_NUMBER() OVER (PARTITION BY ChildName ORDER BY Id DESC) AS rn FROM PreEnrollment) p ON p.ChildName LIKE '%'+e.First_Name+'%' AND p.rn=1 WHERE (e.Active='Yes' OR e.Active='YES') AND e.Category<>'CCAP' AND e.Category<>'Foster' AND ISNULL(e.HouseholdIncome,0)>0 AND ISNULL(e.HouseholdSize,0)>0 AND ${ccapSqlPredicate('e.HouseholdIncome','e.HouseholdSize')} ORDER BY e.Last_Name`,
            foodDetail:    `SELECT r.Room,e.Last_Name,e.First_Name,ISNULL(e.HouseholdIncome,'') AS HouseholdIncome,ISNULL(CAST(e.HouseholdSize AS NVARCHAR),'') AS HouseholdSize,ISNULL(e.F_R_P_Food,'') AS FRP,ISNULL(e.PublicBenefits,'') AS Benefits FROM rptMasterEnrollment e LEFT JOIN dimClassrooms r ON e.RoomNumber=r.RoomNumber WHERE e.Active='Yes' OR e.Active='YES' ORDER BY r.Room,e.Last_Name`,
            summerProgram: `IF EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME='SummerProgram') SELECT s.ChildLastName,s.ChildFirstName,s.ChildAge,ISNULL(e.F_R_P_Food,'Unknown') AS FRP,s.Days,s.ParentLastName,s.ParentFirstName,s.ParentPhone FROM SummerProgram s LEFT JOIN rptMasterEnrollment e ON s.ChildFirstName=e.First_Name AND s.ChildLastName=e.Last_Name ORDER BY s.ChildLastName`,
            // The rooms themselves (number, name, capacity), in youngest-first order.
            // The projection fills these seats by age, so it needs every room — including
            // empty ones — and their DCFS capacity.
            projRooms:     `SELECT r.RoomNumber, r.Room, r.DCFSCapacity, ISNULL(r.Type,'') AS Type, ISNULL(r.AgeRange,'') AS AgeRange FROM dimClassrooms r ORDER BY ${ROOM_AGE_ORDER}`,
            // One row per ACTIVE enrolled child: age (birth date), current room, and the
            // days they attend. The projection sorts these youngest-first and seats them.
            enrolledChildren: `SELECT e.Id, e.First_Name, e.Last_Name, ISNULL(CONVERT(NVARCHAR(10),e.Birth_date,120),'') AS BirthDate, ISNULL(e.Days_Old,0) AS DaysOld, ISNULL(e.RoomNumber,0) AS RoomNumber, ISNULL(e.Monday,0) AS Mon, ISNULL(e.Tuesday,0) AS Tue, ISNULL(e.Wednesday,0) AS Wed, ISNULL(e.Thursday,0) AS Thu, ISNULL(e.Friday,0) AS Fri, ISNULL(e.PFA_PI_na,'') AS Program, ISNULL(CONVERT(NVARCHAR(10),e.Start_Date,120),'') AS StartDate FROM rptMasterEnrollment e WHERE e.Active='Yes' OR e.Active='YES'`,
            // One row per PENDING waiting-list child: age, the program applied for, and the
            // days requested. The projection seats these alongside the enrolled children.
            waitlistChildren: `SELECT p.Id, ISNULL(p.ChildName,'') AS ChildName, ISNULL(CONVERT(NVARCHAR(10),p.ChildBirthDate,120),'') AS BirthDate, ISNULL(p.AgeGroup,'') AS AgeGroup, ISNULL(p.DaysRequested,'') AS DaysRequested, ISNULL(CAST(p.Score AS NVARCHAR),'') AS Score, ISNULL(CONVERT(NVARCHAR(10),p.ChildStartDate,120),'') AS StartDate FROM PreEnrollment p WHERE ISNULL(p.WaitlistStatus,'Pending') NOT IN ('Enrolled','Declined')`,
        };
        /* Each query below is a separate synchronous sqlcmd.exe spawn, and this handler
           runs them serially on the single Node thread — so a caller that needs only one
           section still paid for all ~16 process spawns (and blocked every other request
           for the duration). The two attendance pages hit this endpoint on every load but
           use only a few sections. `?only=a,b,c` runs just those sections; no param keeps
           the original behaviour (every section), so existing callers are unaffected.
           projectedAttendance is derived in Node from three source queries, so asking for
           it automatically pulls those in. */
        const onlyParam = new URLSearchParams(req.url.split('?')[1] || '').get('only');
        let wanted = null;
        if (onlyParam) {
            wanted = new Set(onlyParam.split(',').map(s => s.trim()).filter(Boolean));
            if (wanted.has('projectedAttendance')) {
                wanted.add('projRooms'); wanted.add('enrolledChildren'); wanted.add('waitlistChildren');
            }
            // actualRoster (per-room list of currently enrolled children, with ages) is
            // derived in Node from the room list + enrolled children, like projectedAttendance.
            if (wanted.has('actualRoster')) {
                wanted.add('projRooms'); wanted.add('enrolledChildren');
            }
        }

        const results = {};
        for (const [key, sql] of Object.entries(queries)) {
            if (wanted && !wanted.has(key)) continue;
            const r = runSQL(sql);
            if (!r.ok) { results[key] = { error: r.error }; continue; }
            results[key] = sqlCells(r.data);
        }

        /* Projected attendance as a youngest-to-oldest ROOM ALLOCATION.

           Rather than aggregate demand per program, this seats every child (enrolled +
           waiting list) into an actual room. Within a program the children are sorted
           youngest-first and the program's rooms are filled youngest-room-first up to each
           room's DCFS capacity; when a room fills, the older children spill into the next
           room. Children who do not fit any room are "squeezed out" — which is exactly the
           capacity pressure the director wants to see. Done per weekday, because a child
           only occupies a seat on the days they attend/requested. */
        if (!wanted || wanted.has('projectedAttendance')) {
            // Optional ?excludeIds=w3,w7 — children to leave OUT of the seating, so the
            // roster filter can ask "what would the rooms look like without these?". Keys are
            // namespaced strings ('e'+id enrolled, 'w'+id waitlist) to keep the two id spaces
            // apart; the roster filter sends waitlist keys (unchecked = excluded).
            const qs = new URLSearchParams(req.url.split('?')[1] || '');
            const exParam = qs.get('excludeIds');
            const excludeIds = exParam
                ? new Set(exParam.split(',').map(s => s.trim()).filter(Boolean))
                : null;
            // Optional what-if ?scenario=convert7toInfant — reshapes the ladder for this one
            // response (never the DB). Any other value is ignored (normal projection).
            const scenario = qs.get('scenario') || null;
            results.projectedAttendance = buildProjectedAttendance(
                results.projRooms, results.enrolledChildren, results.waitlistChildren, excludeIds, scenario);
        }

        /* actualRoster — one row per room (youngest-first room order, same as projRooms)
           with the children CURRENTLY assigned to that room and their age, so the client
           can show "actual vs projected" side by side. Mirror shape to projectedAttendance's
           roster entries: { roomNumber, room, roster:[{name, birthDate, ageDays, pfaPi}] }. */
        if (!wanted || wanted.has('actualRoster')) {
            results.actualRoster = buildActualRoster(results.projRooms, results.enrolledChildren);
        }

        return sendJSON(res, 200, results);
    }

    // GET waiting list count (lightweight - for badge)
    if (req.method === 'GET' && url === '/api/waitinglist/count') {
        if (!checkAuth(req, res)) return;
        const r = runSQL(`SELECT COUNT(*) AS Total FROM PreEnrollment WHERE ISNULL(WaitlistStatus,'Pending') NOT IN ('Enrolled','Declined')`);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const line = r.data.trim().split('\n').find(l => l.trim() && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()));
        const count = parseInt(line) || 0;
        return sendJSON(res, 200, { count });
    }

    // GET waiting list (internal - protected)
    if (req.method === 'GET' && url === '/api/waitinglist') {
        if (!checkAuth(req, res)) return;
        runSQL(`IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='PreEnrollment' AND COLUMN_NAME='DaysRequested') ALTER TABLE PreEnrollment ADD DaysRequested NVARCHAR(50)`);
        // Rows come back as pipe-delimited text split on newlines, so any newline inside a
        // free-text column would break one record into bogus rows. Flatten those columns here.
        const flat = col => `REPLACE(REPLACE(ISNULL(${col},''),CHAR(13),' '),CHAR(10),' ')`;
        const r = runSQL(`SELECT Id,SubmittedAt,FirstName,LastName,Phone,Email,${flat('ChildrenInfo')} AS ChildrenInfo,ChildName,ChildBirthDate,ISNULL(ChildStartDate,'') AS ChildStartDate,AgeGroup,Homeless,FosterAdopted,IEP,EarlyIntervention,AbuseHistory,MentalIllness,DcfsInvolvement,SubstanceAbuse,CaregiverOther,FamilyDeath,LowBirthWeight,ParentIncarcerated,TeenParent,NoHSDiploma,BornOutsideUS,NonEnglishHome,ActiveMilitary,PublicBenefits,${flat('LivingSituation')} AS LivingSituation,City,HouseholdIncome,ISNULL(CAST(HouseholdSize AS NVARCHAR),'') AS HouseholdSize,Score,ISNULL(WaitlistStatus,'Pending') AS WaitlistStatus,${flat('Notes')} AS Notes,ISNULL(DaysRequested,'') AS DaysRequested FROM PreEnrollment ORDER BY Score DESC,SubmittedAt ASC`);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const rows = r.data.trim().split('\n')
            // Every real row starts with a numeric Id; that also drops any stray continuation line.
            .filter(l => /^\s*\d+\s*\|/.test(l) && !l.includes('rows affected') && !/^[-|]+$/.test(l.trim()))
            .map(l => {
                const v = l.split('|').map(x => x.trim());
                return { Id:v[0],SubmittedAt:v[1],FirstName:v[2],LastName:v[3],Phone:v[4],Email:v[5],ChildrenInfo:v[6],ChildName:v[7],ChildBirthDate:v[8],ChildStartDate:v[9],AgeGroup:v[10],Homeless:v[11],FosterAdopted:v[12],IEP:v[13],EarlyIntervention:v[14],AbuseHistory:v[15],MentalIllness:v[16],DcfsInvolvement:v[17],SubstanceAbuse:v[18],CaregiverOther:v[19],FamilyDeath:v[20],LowBirthWeight:v[21],ParentIncarcerated:v[22],TeenParent:v[23],NoHSDiploma:v[24],BornOutsideUS:v[25],NonEnglishHome:v[26],ActiveMilitary:v[27],PublicBenefits:v[28],LivingSituation:v[29],City:v[30],HouseholdIncome:v[31],HouseholdSize:v[32],Score:v[33],WaitlistStatus:v[34],Notes:v[35],DaysRequested:v[36]||'' };
            });
        return sendJSON(res, 200, rows);
    }

    // PUT update waitlist status (internal - protected)
    if (req.method === 'PUT' && url.startsWith('/api/waitinglist/')) {
        if (!checkAuth(req, res)) return;
        const id = parseInt(url.split('/')[3], 10);
        if (!id) return sendJSON(res, 400, { error: 'Which record? (no id)' });
        readBody(req, (err, d) => {
            if (err) return sendJSON(res, 400, { error: 'Invalid JSON' });
            const fields = [];
            if (d.status !== undefined) fields.push(`WaitlistStatus=${esc(d.status)}`);
            if (d.notes !== undefined) fields.push(`Notes=${esc(d.notes)}`);
            if (d.ageGroup !== undefined) fields.push(`AgeGroup=${esc(d.ageGroup)}`);
            // The family's requested start date (editable in the waiting-list table). An
            // empty string clears it (NULL); esc() maps '' to NULL, so this handles both.
            if (d.childStartDate !== undefined) fields.push(`ChildStartDate=${esc(d.childStartDate)}`);
            if (!fields.length) return sendJSON(res, 400, { error: 'Nothing to update' });
            /* This used to return {success:true} on r.ok alone - so a bad id, or a value
               too long for its column (sqlcmd exits 0, discards the write), reported
               success while changing nothing. That is the mechanism behind a waitlist
               row that "looks" flipped to Enrolled but never actually changed. Verify:
               surface a batch error, and confirm a row was actually updated. */
            const r = runSQL(`UPDATE PreEnrollment SET ${fields.join(',')} WHERE Id=${id};SELECT @@ROWCOUNT AS Updated;`);
            if (!r.ok) return sendJSON(res, 500, { error: r.error });
            if (r.sqlError) return sendJSON(res, 500, { error: r.sqlError });
            const m = String(r.data || '').match(/(\d+)/);
            if (!m || parseInt(m[1], 10) === 0) {
                return sendJSON(res, 404, { error: 'No pre-enrollment record with id ' + id
                    + ' was updated. It may have been removed, or the list is stale - reload and retry.' });
            }
            sendJSON(res, 200, { success: true });
        });
        return;
    }

    /* DELETE a waiting-list entry (internal - protected).

       A hard delete, for removing test submissions and junk from the pre-enrollment
       list. Real families that decide against a spot are marked Declined (a status)
       rather than deleted, so this is deliberately a separate, explicit action. Keyed
       on the numeric Id and scoped to a single row, so it cannot delete more than the
       one asked for. A row already promoted to enrollment keeps its own
       rptMasterEnrollment record — this only removes the pre-enrollment intake row. */
    if (req.method === 'DELETE' && url.startsWith('/api/waitinglist/')) {
        if (!checkAuth(req, res)) return;
        const id = parseInt(url.split('/')[3], 10);
        if (!id) return sendJSON(res, 400, { error: 'Which record? (no id)' });
        /* Report how many rows were actually removed, not just that the SQL ran.
           DELETE ... WHERE Id=<missing> succeeds with zero rows affected, which would
           otherwise read as a successful delete and leave the record on the list. */
        const r = runSQL(`DELETE FROM PreEnrollment WHERE Id=${id};SELECT @@ROWCOUNT AS Deleted;`);
        if (!r.ok) return sendJSON(res, 500, { error: r.error });
        const m = String(r.data || '').match(/(\d+)/);
        const deleted = m ? parseInt(m[1], 10) : 0;
        console.log('[WAITLIST] delete request for record ' + id + ' -> ' + deleted + ' row(s) removed');
        if (!deleted) {
            return sendJSON(res, 404, { error: 'No pre-enrollment record with id ' + id
                + ' was found to delete. It may already be gone, or the list is showing a '
                + 'stale id — reload the waiting list and try again.' });
        }
        return sendJSON(res, 200, { success: true, deleted: deleted });
    }

    // External public site static files
    if (url.startsWith('/public')) {
        let subPath = decodeURIComponent(url.slice('/public'.length) || '/');
        if (subPath === '' || subPath === '/') subPath = '/index.html';
        const filePath = path.join(EXTERNAL_DIR, subPath);
        console.log('[PUBLIC]', url, '->', filePath);
        fs.readFile(filePath, (err, data) => {
            if (err) { console.error('[PUBLIC 404]', filePath); res.writeHead(404); return res.end('Not found'); }
            sendStatic(req, res, filePath, data, noStoreFor(filePath));
        });
        return;
    }

    // Portal page (admin splash)
    if (url === '/portal' || url === '/portal/') {
        const rootIndex = path.join(__dirname, '..', 'index.html');
        fs.readFile(rootIndex, (err, data) => {
            if (err) { res.writeHead(404); return res.end('Not found'); }
            sendStatic(req, res, rootIndex, data, noStoreFor('index.html'));
        });
        return;
    }

    // Parent Portal (public - no auth)
    if (url === '/parent' || url === '/parent/') {
        const parentPage = path.join(__dirname, 'parent.html');
        fs.readFile(parentPage, (err, data) => {
            if (err) { res.writeHead(404); return res.end('Not found'); }
            // No-store so parents always get the current page, not a stale cached copy.
            sendStatic(req, res, parentPage, data, noStoreFor('parent.html'));
        });
        return;
    }

    // Root landing page — serve public site
    if (url === '/' || url === '/index.html') {
        const pubIndex = path.join(EXTERNAL_DIR, 'index.html');
        fs.readFile(pubIndex, (err, data) => {
            if (err) { res.writeHead(404); return res.end('Not found'); }
            res.writeHead(200, Object.assign({ 'Content-Type': 'text/html' }, noStoreFor('index.html')));
            res.end(data);
        });
        return;
    }

    /* A short address for the staff sign-in page: /me.

       It exists to be said out loud and written on a noticeboard, which the real
       path is not. Served rather than redirected so the address bar keeps the short
       form. The page itself carries no data — it posts credentials and receives a
       token — so it needs no gate of its own. */
    if (url === '/me' || url === '/me/') {
        return fs.readFile(path.join(__dirname, 'my-portal.html'), (err, data) => {
            if (err) { res.writeHead(404); return res.end('Not found'); }
            res.writeHead(200, Object.assign({ 'Content-Type': 'text/html' },
                noStoreFor('my-portal.html')));
            res.end(data);
        });
    }

    /* The classroom signing kiosk: /classrooms. A teacher opens this on the room
       tablet, enters the classroom password, picks a room, and hands the tablet to a
       parent to sign. Served with no server gate of its own (like /me) — the page
       gates itself with the classroom password and every DATA request it makes is
       checked by checkClassroomAuth, which reaches child paperwork only. */
    if (url === '/classrooms' || url === '/classrooms/') {
        return fs.readFile(path.join(__dirname, 'classrooms.html'), (err, data) => {
            if (err) { res.writeHead(404); return res.end('Not found'); }
            res.writeHead(200, Object.assign({ 'Content-Type': 'text/html' },
                noStoreFor('classrooms.html')));
            res.end(data);
        });
    }

    // PAS static files (protected - served under /pas/)
    if (url.startsWith('/pas/') || url === '/pas') {
        const subPath = url === '/pas' || url === '/pas/' ? '/pas-documentation.html' : url.replace('/pas', '');
        const filePath = path.join(__dirname, '..', 'PAS', subPath);
        fs.readFile(filePath, (err, data) => {
            if (err) { res.writeHead(404); return res.end('Not found'); }
            sendStatic(req, res, filePath, data, noStoreFor(filePath));
        });
        return;
    }

    /* Canonicalise the directory addresses before serving them.

       /staff and /staff/ both used to return the portal, which looks harmless and is not.
       A browser at /staff takes the base for relative URLs to be /, so every relative
       reference on the page resolves one level too high: "auth.js" becomes /auth.js, 404s,
       and the sign-in form then fails with "CofpAuth is not defined" on a page that
       otherwise looks completely normal. It cost somebody an evening thinking they had the
       password wrong.

       Fixing the one relative reference is not enough on its own, because the next
       relative reference anybody adds brings the bug back. Redirecting is the fix that
       keeps working.

       302 rather than 301 deliberately. A 301 is cached by the browser more or less
       forever, and this project has already been bitten once by a redirect it could not
       easily take back; the extra round trip on a bare /staff costs nothing measurable. */
    if (url === '/staff' || url === '/pas') {
        // url has the query stripped, so the query is carried over from req.url by hand.
        // Dropping it would break /staff?staffId=5 style links silently.
        const q = req.url.indexOf('?');
        res.writeHead(302, { Location: url + '/' + (q >= 0 ? req.url.slice(q) : '') });
        return res.end();
    }

    // Internal static files (protected) - served under /staff/
    // Allow images/css without auth (needed for login page logo)
    /* Not for /staff/handouts/: those files live in Handouts/, not Internal/, and are
       served by the handouts route below. Without this exclusion a handout's screenshots
       (e.g. Handouts/PDR-Update-Images/*.png) were looked up in Internal/ and 404'd. */
    if (url.startsWith('/staff') && !url.startsWith('/staff/handouts/')
        && (url.endsWith('.png') || url.endsWith('.jpg') || url.endsWith('.css'))) {
        const subPath = url.replace('/staff', '');
        const filePath = path.join(__dirname, subPath);
        fs.readFile(filePath, (err, data) => {
            if (err) { res.writeHead(404); return res.end('Not found'); }
            /* No noStoreFor here, deliberately — images and stylesheets are the two
               things that rarely change and are not what breaks after a deploy, so they
               stay freely cacheable. sendStatic still gives them an ETag, so even a
               revalidating browser gets a 304 rather than the bytes. */
            sendStatic(req, res, filePath, data);
        });
        return;
    }
    /* Staff-facing handouts (training sheets, parent/staff guides). These live in the
       Handouts/ folder, a SIBLING of Internal/, not under it — so they are served by
       their own route rather than the generic /staff handler below (which maps into
       Internal/). Read-only, and constrained to within the Handouts folder so a
       ../ cannot escape it. */
    if (url.startsWith('/staff/handouts/')) {
        const HANDOUTS_DIR = path.join(__dirname, '..', 'Handouts');
        const rel = decodeURIComponent(url.replace('/staff/handouts/', ''));
        const filePath = path.join(HANDOUTS_DIR, rel);
        if (!filePath.startsWith(HANDOUTS_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
        fs.readFile(filePath, (err, data) => {
            if (err) { res.writeHead(404); return res.end('Not found'); }
            sendStatic(req, res, filePath, data, noStoreFor(filePath));
        });
        return;
    }
    if (url.startsWith('/staff')) {
        // Serve staff HTML files without Basic Auth popup - the portal has its own password gate
        const subPath = url === '/staff' || url === '/staff/' ? '/index.html' : url.replace('/staff', '');
        const filePath = path.join(__dirname, subPath);
        fs.readFile(filePath, (err, data) => {
            if (err) { res.writeHead(404); return res.end('Not found'); }
            /* The hot path: this is what serves isbe.html (~360 KB) and
               staff-portal.html (~257 KB) with their scripts. */
            sendStatic(req, res, filePath, data, noStoreFor(filePath));
        });
        return;
    }

    // Fallback: try serving from External directory (public site assets at root level)
    const extPath = decodeURIComponent(url);
    const extFile = path.join(EXTERNAL_DIR, extPath);
    fs.readFile(extFile, (err, data) => {
        if (err) { res.writeHead(404); return res.end('Not found'); }
        sendStatic(req, res, extFile, data);
    });
}

server.listen(PORT, () => {
    console.log(`HTTP Server: http://localhost:${PORT}`);
    console.log(`DB: ${DB_SERVER} / ${DB_NAME}`);
    // Set up the enrollment-history table shortly after boot, so the first save does not
    // pay for it. If the database is not reachable yet, the first save retries.
    setTimeout(() => {
        try {
            const e = history.ensure();
            if (!e.ok) console.error('[HISTORY] setup deferred: ' + e.error);
        } catch (err) { console.error('[HISTORY] setup deferred: ' + err.message); }
    }, 3000);
});

if (httpsServer) {
    httpsServer.listen(HTTPS_PORT, () => {
        console.log(`HTTPS Server: https://localhost:${HTTPS_PORT}`);
    });
}
