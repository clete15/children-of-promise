# Site URLs

Server IP: `160.153.187.39` (Port 80)
Domain: `childrenofpromisedaycare.com`

| Site | URL |
|------|-----|
| External / Public Site | https://childrenofpromisedaycare.com/ |
| Admin Portal | https://childrenofpromisedaycare.com/portal |
| Internal Staff Portal | https://childrenofpromisedaycare.com/staff/ |
| ISBE PFA/PI Management | https://childrenofpromisedaycare.com/staff/isbe.html |

## Domain & DNS — READ BEFORE TOUCHING

Confirmed by WHOIS/registry lookup, Aug 2026:

- **Registrar: Wix.com Ltd.** (not GoDaddy). Nameservers `NS4.WIXDNS.NET`, `NS5.WIXDNS.NET`.
- **Renews 13 Oct 2026**, auto-renew ON (Wix shows "Renews on", which means active).
- Domain status is `clientTransferProhibited` **and** `clientUpdateProhibited` — a registrar
  lock. This, not Wix policy, is why the nameservers can't be changed self-service. Lifting it
  is a Wix support request, so Cloudflare remains possible but not DIY.
- Wix does **DNS only**. The root A record points to the VPS. No Wix site is served.
- **The server IP is in GoDaddy's range** (`160.153.0.0/16`, GO-DADDY-COM-LLC), but the VPS
  does **not** appear in the GoDaddy account that holds `escapeband.net`. It is a second
  GoDaddy login, most likely under a Children of Promise email. Find it via an old GoDaddy
  receipt naming the server — the address it was sent to is the login.

### ⚠ Two buttons that will take the whole site down

Both look like the helpful thing to press. Neither is.

1. **Wix Domains page → "Try Again"** on the red *"Your domain is set to point away from
   Wix"* banner. That banner is a **permanent false alarm**. Pointing away from Wix is the
   intended setup — the real site is on the VPS. Clicking it reconnects the domain to Wix and
   takes down the public site, the staff portal, the ISBE pages and the roster together. DNS
   propagation makes it slow to undo.
2. **Wix site dashboard → "Connect Domain"** under the site name. Same outcome, same reason.

Wix will keep showing that error for as long as the setup is correct. Leave it alone.

## Office editing (OnlyOffice Docs) — hard-won, read before touching

Word and Excel files in the document library open and save in the browser.
Working as of 7 Sep 2026. Four things had to be true at once; each one broke it
alone, and the symptoms all looked like the same vague error.

**1. nginx must listen on 8080, not 80.**
`C:\Program Files\ONLYOFFICE\DocumentServer\nginx\conf\ds.conf`, lines 3-4:
```
listen 0.0.0.0:8080;
listen [::]:8080 default_server;
```
The installer sets 80, which our node server already owns, so nginx silently
failed to start on a loop since installation. A `.bak` of the original is beside
it. **An OnlyOffice upgrade will almost certainly reset this to 80** — that is
the first thing to check if editing ever stops working. Symptom: assets 404, and
`nginx\Proxy_*.err.log` fills with `bind() to 0.0.0.0:80 failed (10013)`.

**2. Environment variables on the server** (all `setx ... /M`, then a NEW console
before restarting node — `setx` only reaches processes started afterwards):
```
COFP_ONLYOFFICE_URL      http://localhost:8080
COFP_ONLYOFFICE_SECRET   must equal services.CoAuthoring.secret.inbox.string
                         in C:\Program Files\ONLYOFFICE\DocumentServer\config\local.json
COFP_SELF_URL            https://childrenofpromisedaycare.com
```
Copy the secret with PowerShell rather than typing it; verify with
`$s -eq $env:COFP_ONLYOFFICE_SECRET`.

**3. The proxy must PRESERVE the incoming Host header.** Rewriting it to
`localhost:8080` makes the document server build absolute URLs from that, and
hand them to the browser — which cannot reach the server's localhost. Symptom:
`Editor.bin` fails with `net::ERR_CONNECTION_*`.

**4. The proxy must NOT strip the `/<version>-<hash>/` path prefix.** That prefix
is nginx's own cache-busting scheme and nginx redirects unversioned paths back to
versioned ones, so stripping creates a loop. Symptom: the editor's service worker
fails with `net::ERR_FAILED` on its asset JSON files. Stripping WAS correct while
nginx was dead and docservice answered alone — it became wrong the moment nginx
started, which is the trap.

Diagnosing: the server console logs `[OFFICE WS]` for every socket (success
included) and `[OFFICE PROXY]` for proxy failures. The browser Console tab is
more informative than the Network tab for editor faults. Service workers cache
hard — always hard-refresh, and use incognito to rule out a stale one.

Saves return through `/api/office-callback` and **keep the previous version**
as `name (before YYYY-MM-DD-HH-MM-SS).ext`. Nothing overwrites compliance
evidence irrecoverably. WHERE it is kept (Dec 2026): inside a monitoring-visit
folder the copy goes to that folder's `_Archive`, so it does not show up on the
compliance card or in the SharePoint zip export; everywhere else (Child Files,
Staff) it stays beside the file. See `isMonitoringRel()` in `server.js`.

## Architecture

- **Server:** Node.js on Windows Server (`C:\app\Internal\server.js`), port 80 + 443 (SSL via Let's Encrypt)
- **Database:** SQL Server Express (`localhost\SQLEXPRESS`, DB: `CofPMillstadt`)
- **Tables:** `rptMasterEnrollment` (students, has Id PK), `dimClassrooms`, `PreEnrollment` (waiting list), `ISBETracking` (linked by StudentId), `SummerProgram`
- **GitHub:** https://github.com/clete15/children-of-promise.git (branch: master)
- **Deploy:** Push to GitHub → Deploy button on portal or `git pull` on server → restart with `.\startup.bat`

## Current Tabs (ems.html)

Waiting List | EMS | Room Roster | Benefits | Reports | Alerts

## ISBE Page (isbe.html)

- PFA Roster / PI Roster sidebar
- Checklist columns: Permission Slip, Parent Interview, Proof of Income, Beg ASQ, Beg ASE, Mid Year Report, End ASQ, End ASE, End Year Report
- Linked to `ISBETracking` table by `StudentId` (FK to `rptMasterEnrollment.Id`)

## Parent Interview Form — built, do not rebuild

Done. ~100 fields, defined once in `Internal/pi-interview-schema.js` and rendered by
BOTH the ISBE admin roster (`isbe.html`) and the parent portal (`parent.html`), so the
family and the office always see the identical form. Saves to `ParentInterviews`, with
everything beyond the summary columns held in a `FormData` JSON blob — so adding a field
needs no migration. Files a PDF on save and auto-ticks `ParentInterview`.

- An uploaded signed **scan** is authoritative: if one exists the roster opens it and
  the save endpoint returns 409 rather than creating a second interview.
- Pre-enrollment answers are carried forward by ONE declarative crosswalk,
  `PI_INTERVIEW_PREFILL` + `applyInterviewPrefill()` in `pi-interview-schema.js`. Add
  mappings there, never in a page — the two pages had their own copies and drifted.
- The old "From the Pre-Enrollment Application" section was **removed** from the Parent
  Interview — it duplicated priority-population data that already lives on the waiting
  list and the Weighted Eligibility form, which is the only place it is needed.
- It is **entirely separate** from the ASQ/ASE parent questionnaire. Different document,
  different table, no shared state. The names collide; the things do not.

## F/R/P Rules

- Free: public benefits (WIC/Medicaid/SNAP/TANF), Foster, Military, PFA program, or income ≤ 130% FPL
- Reduced: income ≤ 185% FPL
- Paid: everything else
- Thresholds auto-select by date (2025-2026 active now, 2026-2027 activates July 1, 2026)
- CCAP eligibility: 225% FPL (separate from food program)

## Backlog

- **SSL Certificate** — ✅ Done (Let's Encrypt, auto-renews)
- **Install SSMS locally** — ✅ Done
- **Parent Interview Form** — ✅ Done (see the section above)
- **`staff-portal.html` `loadClassroomData()` destructuring off-by-one** — ✅ Done. The
  promise is named (`weightedP`) and awaited directly instead of counting commas, so
  `CLS_WEIGHTED` loads. Same bug, same fix, as `isbe.html`. See `sql-reads.md`.
- **A room's teachers had two sources** — ✅ Done (Nov 2026). `dimClassrooms.TeacherDescription`
  was a hand-typed copy of the staff room links and drifted: room 3 read
  "Megan / New Teacher" long after Lindsey took it, and that text printed on parent
  permission slips. Nothing reads or writes that column now; a room's teachers are the
  `Staff` rows linked to it (`RoomNumber` = slot 1, `SecondaryRoomNumber` = slot 2),
  resolved by `roomTeacherCaptions()` in `server.js`. The column is orphaned in the
  table — do not start using it again.
- **`ChildFiles` has 71 `WeightedEligibility/generated` rows for ~17 children** — the
  backfill re-indexed repeatedly. `indexWeightedEligibilityDoc` now DELETEs before
  INSERTing so it will not grow further, but the existing duplicates are still there and
  inflate every `/api/child-files` payload. Cleanup written and awaiting a run:
  `Internal/childfiles_dedupe_weighted_2026_11.sql` (STEP 1 lists, STEP 2 deletes).
- **Megan's wage changes mid-year** — $18.10 now, **$20.73 from 1 Jan 2027**. The
  Personnel Activity sheet holds ONE wage per person (`doc.rates`, on the sheet itself,
  not the Staff record) and a change only affects months calculated after it is saved.
  So the wage must be edited on the FY2026 sheet **on or just after 1 Jan**, before
  January is calculated: earlier months then keep $18.10 and January onward uses $20.73.
  Editing it early would recalculate Oct–Dec at the new rate and contradict payroll.
  A date-effective wage would remove the deadline; not built.
- **Pre-enrollment → Parent Interview crosswalk** — ✅ Done. Deferred piece: nothing
  maps `ChildStartDate`; `Score`/`WaitlistStatus` are deliberately excluded.
- **Cloudflare / transfer domain from Wix** — blocked by a registrar lock
  (`clientUpdateProhibited`), not by Wix refusing. Ask Wix support to unlock if ever wanted.
  SSL was done directly on the server instead, so there is no pressing need. See Domain & DNS above.
- **Nothing on the VPS is backed up** — OneDrive was quietly covering the documents
  folder and no longer does. Two gaps, and the second is the bigger one:
  - `C:\app\Internal\documents` (scanned evidence: parent interviews, income proof,
    report cards, signed forms).
  - **The database.** SQL Server Express `CofPMillstadt` has no backup job at all. If
    the VPS is lost, every ISBE record, screening score, parent interview and staff
    credential goes with it. The documents are at least re-scannable from paper; the
    database is not.
  Requirements for any fix: the copy must live OFF the VPS (a GoDaddy snapshot of the
  same machine does not survive losing the machine or the account), must keep versions
  (so an overwrite or ransomware does not propagate), must be encrypted since it is
  children's PII, and the restore must be file-level and actually tested once.
  Not built. See the Backup section below once it is.
