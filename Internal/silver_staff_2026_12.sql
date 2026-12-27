USE CofPMillstadt;

/* Staff changes for the ExceleRate Silver work, 20 Dec 2026.
   -----------------------------------------------------------------------------
     1. Madeline Muir no longer works here   -> mark inactive (leaves every calculation).
     2. Janell Poenitske returns in ~4 days  -> mark active again (back in the formula).
     3. Janell is teamed with Keyona Hentz   -> same classroom as Keyona, the PFA Preschool.

   You can do all three in the app instead, once the latest deploy is live:
     Classrooms & Staffing > "+/- Teacher" > Mark inactive (Madeline) / Reactivate (Janell),
     then set Janell as Teacher 2 of the PFA Preschool room and Save.
   This file does the same thing in one go, and is safe to run twice.

   Nothing is deleted. Madeline's record and credential history stay; she is only
   switched off. Janell's old room link is replaced, and STEP 1 shows it first so it can be put back.

   Run STEP 1 first and read it. Then run STEP 2. Then read STEP 3 to prove it.
*/

/* ── STEP 1: look first ───────────────────────────────────────────────────── */
SELECT Id, Name, Role, ISNULL(CAST(Active AS INT),1) AS Active, InactiveDate,
       RoomNumber, Classroom, SecondaryRoomNumber, SecondaryClassroom
  FROM Staff
 WHERE Name LIKE N'%Madeline%' OR Name LIKE N'%Janell%' OR Name LIKE N'%Keyona%'
 ORDER BY Name;

/* Keyona's room is the PFA Preschool. Janell will be put in the same room. */
SELECT s.Name AS Keyona, s.RoomNumber, c.Room AS PreschoolRoom
  FROM Staff s LEFT JOIN dimClassrooms c ON c.RoomNumber = s.RoomNumber
 WHERE s.Name = N'Keyona Hentz';

/* ── STEP 2: make the changes ─────────────────────────────────────────────── */
DECLARE @maddie INT = (SELECT TOP 1 Id FROM Staff WHERE Name = N'Madeline Muir');
DECLARE @janell INT = (SELECT TOP 1 Id FROM Staff WHERE Name = N'Janell Poenitske');
DECLARE @room   INT = (SELECT TOP 1 RoomNumber FROM Staff WHERE Name = N'Keyona Hentz');

-- 1. Madeline: inactive as of today (change the date if her last day was earlier).
UPDATE Staff
   SET Active = 0, InactiveDate = CONVERT(NVARCHAR(10), GETDATE(), 23), UpdatedAt = GETDATE()
 WHERE Id = @maddie;

-- 2 and 3. Janell: active again, in Keyona's room (only if Keyona's room was found).
UPDATE Staff
   SET Active = 1, InactiveDate = NULL,
       RoomNumber = @room,
       Classroom = (SELECT Room FROM dimClassrooms WHERE RoomNumber = @room),
       SecondaryRoomNumber = NULL, SecondaryClassroom = NULL,
       UpdatedAt = GETDATE()
 WHERE Id = @janell AND @room IS NOT NULL;

/* ── STEP 3: prove it (a POST /api/sql batch says "success" even when a statement failed) ──
   Expect: Madeline Active 0 with today's date; Janell Active 1 with the same RoomNumber as Keyona. */
SELECT Id, Name, ISNULL(CAST(Active AS INT),1) AS Active, InactiveDate, RoomNumber, Classroom
  FROM Staff
 WHERE Name IN (N'Madeline Muir', N'Janell Poenitske', N'Keyona Hentz')
 ORDER BY Name;

/* To put Janell's old room back, use the RoomNumber STEP 1 showed for her:
     UPDATE Staff SET RoomNumber = <old>, Classroom = (SELECT Room FROM dimClassrooms WHERE RoomNumber = <old>)
      WHERE Name = N'Janell Poenitske';
*/
