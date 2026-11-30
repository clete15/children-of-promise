USE CofPMillstadt;

/* STEP 1's second query uses an XML data type method (.value) to list the staff in a
   room, and SQL Server refuses those unless these SET options are right. sqlcmd - which
   is what both SSMS-via-this-file and the portal SQL box end up using - leaves ARITHABORT
   OFF, so without this the query fails with "SELECT failed because the following SET
   options have incorrect settings". Harmless to set; required to run. */
SET ANSI_NULLS ON;
SET ANSI_PADDING ON;
SET ANSI_WARNINGS ON;
SET ARITHABORT ON;
SET CONCAT_NULL_YIELDS_NULL ON;
SET QUOTED_IDENTIFIER ON;
SET NUMERIC_ROUNDABORT OFF;

/* Mark Janell inactive — she is away and returns at the beginning of January 2027.
   -----------------------------------------------------------------------------
   Reversible by design. This is the same soft delete the staff portal's Delete
   button performs (DELETE /api/staff/:id sets Active=0): the row STAYS, because
   her qualifications and training history are compliance evidence and must not
   leave the record. She is simply excluded from the active roster. To bring her
   back in January, set Active=1 — the staff portal lists former staff for exactly
   that, so this can be undone from the UI without SQL.

   You can also do this entirely in the UI: Staff Portal > her card > Delete. It
   runs the same UPDATE. This file exists so the change is recorded and so you can
   see what it touches first.

   TWO KNOWN SIDE EFFECTS, both correct, so they do not surprise you:

   1. Any room she is the only teacher linked to will show NO teacher. A room's
      teachers are the active Staff rows linked to it, so going inactive removes
      her from the room caption everywhere at once — roster, forms, the food
      report, a parent's permission slip. STEP 1 below shows which rooms those
      are. If a room would be left blank, link whoever is actually covering it
      (Teacher 1 / Teacher 2 in Settings > Classrooms) before or after this runs.

   2. The PAS cross-check panel will raise "No staff member is assigned to
      <room>" for any room left empty. That is the check doing its job, not a new
      fault — such a room produces an empty Teaching Staff Qualifications
      worksheet.

   Her Personnel Activity figures for FY2025-26 are untouched. Those live on the
   monthly sheet, not on her staff record, and the months she worked stay exactly
   as recorded. Her name is on that sheet as "Janell".
*/

/* ── STEP 1: look before you change anything ──────────────────────────────────
   Confirms there is exactly ONE match, and shows which rooms she is linked to. */
SELECT Id, Name, ISNULL(CAST(Active AS INT), 1) AS Active,
       RoomNumber, Classroom, SecondaryRoomNumber, SecondaryClassroom
  FROM Staff
 WHERE Name LIKE N'%Janell%'
 ORDER BY Name;

-- Rooms that would be left with no active teacher if she goes inactive.
SELECT c.RoomNumber, c.Room,
       ISNULL(STUFF((
           SELECT N', ' + s2.Name
             FROM Staff s2
            WHERE (s2.RoomNumber = c.RoomNumber OR s2.SecondaryRoomNumber = c.RoomNumber)
              AND ISNULL(s2.Active, 1) = 1
              AND s2.Name NOT LIKE N'%Janell%'
            ORDER BY s2.Id
              FOR XML PATH(''), TYPE
       ).value('.', 'NVARCHAR(MAX)'), 1, 2, ''), N'*** nobody else ***') AS OtherActiveStaff
  FROM dimClassrooms c
 WHERE EXISTS (SELECT 1 FROM Staff s
                WHERE s.Name LIKE N'%Janell%'
                  AND (s.RoomNumber = c.RoomNumber OR s.SecondaryRoomNumber = c.RoomNumber))
 ORDER BY c.RoomNumber;

/* ── STEP 2: make her inactive ────────────────────────────────────────────────
   Run this only once STEP 1 shows a single person and you are happy with the
   room list above. Keyed on the Id from STEP 1 rather than the name, so a second
   "Janell" could never be caught by accident — put her Id in place of 0 below. */

-- UPDATE Staff
--    SET Active = 0,
--        InactiveDate = CONVERT(NVARCHAR(10), GETDATE(), 23),   -- yyyy-mm-dd
--        UpdatedAt = GETDATE()
--  WHERE Id = 0;        -- <<< her Id from STEP 1

/* ── STEP 3: prove it ─────────────────────────────────────────────────────────
   A POST /api/sql batch reports success even when a statement inside it failed,
   so read this output rather than trusting the green tick. */
SELECT Id, Name, ISNULL(CAST(Active AS INT), 1) AS Active, InactiveDate
  FROM Staff
 WHERE Name LIKE N'%Janell%';

/* ── January: bring her back ──────────────────────────────────────────────────
   UPDATE Staff SET Active = 1, InactiveDate = NULL, UpdatedAt = GETDATE()
    WHERE Id = 0;        -- her Id
   Then check her room is still set, and re-link her to her classroom if the room
   was reassigned while she was away.
*/
