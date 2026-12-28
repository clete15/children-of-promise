USE CofPMillstadt;

/* Janell Poenitske returns as the ASSISTANT TEACHER to Keyona Hentz in the PFA Preschool
   (Dec 2026). One Staff row decides this everywhere: the room's teacher caption (roster,
   forms, permission slips), the PFA staff counts, ExceleRate Standard 4 (she counts as
   teaching staff; assistants count toward ratio) and her Staff Portal page.

   Sets: Active = 1 (back in every calculation), Role = 'Assistant Teacher',
         Program = 'PFA', primary room = Keyona's room (the PFA Preschool), no second room.
   Keyona's record is not touched. Nothing is deleted.

   The same can be done in the app: Classrooms & Staffing > +/- Teacher > Reactivate
   Janell, set her as Teacher 2 of Pre-School PFA, then on her staff card set Role to
   "Assistant Teacher" and Program to PFA.

   Run STEP 1 and read it, then STEP 2, then check STEP 3. Safe to run twice. */

/* ── STEP 1: look first ─────────────────────────────────────────────────── */
SELECT Id, Name, Role, Program, ISNULL(CAST(Active AS INT),1) AS Active, InactiveDate,
       RoomNumber, Classroom, SecondaryRoomNumber
  FROM Staff
 WHERE Name LIKE N'%Janell%' OR Name = N'Keyona Hentz'
 ORDER BY Name;

/* ── STEP 2: make the change ────────────────────────────────────────────── */
DECLARE @janell INT = (SELECT TOP 1 Id FROM Staff WHERE Name = N'Janell Poenitske');
DECLARE @room   INT = (SELECT TOP 1 RoomNumber FROM Staff WHERE Name = N'Keyona Hentz');

UPDATE Staff
   SET Active = 1, InactiveDate = NULL,
       Role = N'Assistant Teacher',
       Program = N'PFA',
       RoomNumber = @room,
       Classroom = (SELECT Room FROM dimClassrooms WHERE RoomNumber = @room),
       SecondaryRoomNumber = NULL, SecondaryClassroom = NULL,
       UpdatedAt = GETDATE()
 WHERE Id = @janell AND @room IS NOT NULL;

/* ── STEP 3: prove it (the SQL box says "success" even if a statement failed) ──
   Expect Janell: Active 1, Assistant Teacher, PFA, the SAME RoomNumber as Keyona. */
SELECT s.Id, s.Name, s.Role, s.Program, ISNULL(CAST(s.Active AS INT),1) AS Active,
       s.RoomNumber, c.Room
  FROM Staff s LEFT JOIN dimClassrooms c ON c.RoomNumber = s.RoomNumber
 WHERE s.Name IN (N'Janell Poenitske', N'Keyona Hentz')
 ORDER BY s.Name;
