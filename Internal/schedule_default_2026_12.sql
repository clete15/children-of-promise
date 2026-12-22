USE CofPMillstadt;

/* Seed the DEFAULT schedule (the Staff Scheduler's "Default schedule" button) from a real week.
   -----------------------------------------------------------------------------
   Everyone's usual week is taken from the week of 7-Dec-2026, EXCEPT Megan, whose Tuesday was
   marked OFF by mistake that week: her whole week comes from the week of 30-Nov-2026 instead.

   HOW TO RUN (portal SQL box)
     Paste the whole file and run it. @Apply is set to 1, so it WRITES. The preview was already
     checked on 21 Dec 2026 (9 people: 8 from 7-Dec, Megan from 30-Nov). To look without saving
     anything, change "DECLARE @Apply BIT = 1" to 0 first.
   Safe to run more than once. It REPLACES the whole saved default: afterwards it holds exactly the
   people in the preview and nobody else. It touches no week of the schedule itself (StaffSchedule
   is only read), so Personnel Activity hours are not affected.

   AFTER THIS, you maintain the default from the scheduler itself: open any week, make it right,
   and press "Update saved schedule". This file is only the first seed.

   Notes
     - A coverage tag ("@Infants") is dropped: who covered a room is a fact about one day.
     - A person with a saved default gets exactly that week, Sue and Tara included. The page's
       alternating Thursday/Friday (week A / week B) is only used for someone with NO saved
       default, so it no longer overrides a week you saved.
     - Only active people with at least one working day in their source week are saved. Someone
       whose whole week is OFF (or blank) is left out and falls back to the built-in pattern.
   PREVIEW (the SQL box prints no headers), in this order:
     1. "Megan is staff Id N (Name)"  - confirm it is the right Megan
     2. one line per person:  StaffId | Name | Source week | Mon | Tue | Wed | Thu | Fri
        (Megan's line must say 2026-11-30; everyone else 2026-12-07)
     3. TOTALS  - people saved, how many from each week
     4. any WARNING lines (a source week with nothing saved)
   If step 2 prints nothing, that week has no saved shifts in the database. A week shown on the
   scheduler is only saved once "Save all changes" has been pressed on it. */

/* The table, the same definition the server uses; does nothing if it exists. */
IF OBJECT_ID(N'dbo.StaffScheduleDefault', N'U') IS NULL
    CREATE TABLE dbo.StaffScheduleDefault (
        StaffId INT NOT NULL PRIMARY KEY,
        Mon NVARCHAR(40), Tue NVARCHAR(40), Wed NVARCHAR(40), Thu NVARCHAR(40), Fri NVARCHAR(40),
        SourceWeek NVARCHAR(10),
        UpdatedAt DATETIME DEFAULT GETDATE(),
        UpdatedBy NVARCHAR(100)
    );
GO

SET NOCOUNT ON;
SET XACT_ABORT ON;

/* ══════════════════════════════════════════════════════════════════════════════
   0 = preview only.   1 = write.   (The weeks to copy are set just below it.)
   ══════════════════════════════════════════════════════════════════════════════ */
DECLARE @Apply BIT = 1;
DECLARE @Base NVARCHAR(10) = N'2026-12-07';        -- everyone's week
DECLARE @MeganWeek NVARCHAR(10) = N'2026-11-30';   -- Megan's week instead of @Base
DECLARE @MeganId INT = NULL;   -- leave NULL: found by name. Set her Id only if the script says it could not pick one.

/* Megan must be exactly one active staff member, or the script stops without choosing one. */
DECLARE @MeganCount INT;
IF @MeganId IS NULL
BEGIN
    SELECT @MeganCount = COUNT(*) FROM dbo.Staff WHERE Name LIKE N'Megan%' AND ISNULL(CAST(Active AS INT),1) = 1;
    IF @MeganCount <> 1
    BEGIN
        SELECT N'STOPPED: expected exactly one active staff member named Megan, found ' + CAST(@MeganCount AS NVARCHAR(10))
             + N'. Set @MeganId (just above) to her Id from the list below and run again.';
        SELECT Id, Name FROM dbo.Staff WHERE Name LIKE N'Megan%' ORDER BY Name;
        RETURN;
    END
    SELECT @MeganId = Id FROM dbo.Staff WHERE Name LIKE N'Megan%' AND ISNULL(CAST(Active AS INT),1) = 1;
END
SELECT N'Megan is staff Id ' + CAST(@MeganId AS NVARCHAR(10)) + N' (' + Name + N')' FROM dbo.Staff WHERE Id = @MeganId;

IF OBJECT_ID('tempdb..#def') IS NOT NULL DROP TABLE #def;
SELECT * INTO #def FROM (
    /* Everyone's week from @Base, except Megan. */
    SELECT w.StaffId, w.WeekStart AS SourceWeek,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Mon,'')) > 0 THEN RTRIM(LEFT(w.Mon, CHARINDEX(N'@', w.Mon) - 1)) ELSE ISNULL(w.Mon,'') END AS Mon,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Tue,'')) > 0 THEN RTRIM(LEFT(w.Tue, CHARINDEX(N'@', w.Tue) - 1)) ELSE ISNULL(w.Tue,'') END AS Tue,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Wed,'')) > 0 THEN RTRIM(LEFT(w.Wed, CHARINDEX(N'@', w.Wed) - 1)) ELSE ISNULL(w.Wed,'') END AS Wed,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Thu,'')) > 0 THEN RTRIM(LEFT(w.Thu, CHARINDEX(N'@', w.Thu) - 1)) ELSE ISNULL(w.Thu,'') END AS Thu,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Fri,'')) > 0 THEN RTRIM(LEFT(w.Fri, CHARINDEX(N'@', w.Fri) - 1)) ELSE ISNULL(w.Fri,'') END AS Fri
      FROM dbo.StaffSchedule w
     WHERE w.WeekStart = @Base AND w.StaffId > 0 AND w.StaffId <> @MeganId
    UNION ALL
    /* Megan, from her own week. */
    SELECT w.StaffId, w.WeekStart,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Mon,'')) > 0 THEN RTRIM(LEFT(w.Mon, CHARINDEX(N'@', w.Mon) - 1)) ELSE ISNULL(w.Mon,'') END,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Tue,'')) > 0 THEN RTRIM(LEFT(w.Tue, CHARINDEX(N'@', w.Tue) - 1)) ELSE ISNULL(w.Tue,'') END,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Wed,'')) > 0 THEN RTRIM(LEFT(w.Wed, CHARINDEX(N'@', w.Wed) - 1)) ELSE ISNULL(w.Wed,'') END,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Thu,'')) > 0 THEN RTRIM(LEFT(w.Thu, CHARINDEX(N'@', w.Thu) - 1)) ELSE ISNULL(w.Thu,'') END,
           CASE WHEN CHARINDEX(N'@', ISNULL(w.Fri,'')) > 0 THEN RTRIM(LEFT(w.Fri, CHARINDEX(N'@', w.Fri) - 1)) ELSE ISNULL(w.Fri,'') END
      FROM dbo.StaffSchedule w
     WHERE w.WeekStart = @MeganWeek AND w.StaffId = @MeganId
) x
/* Not a usual week: nothing scheduled, or every day OFF (someone who has left, or is away), or
   an inactive staff member. Those people are left out and fall back to the page's built-in pattern. */
WHERE LEN(x.Mon + x.Tue + x.Wed + x.Thu + x.Fri) > 0
  AND NOT (x.Mon = N'OFF' AND x.Tue = N'OFF' AND x.Wed = N'OFF' AND x.Thu = N'OFF' AND x.Fri = N'OFF')
  AND EXISTS (SELECT 1 FROM dbo.Staff st WHERE st.Id = x.StaffId AND ISNULL(CAST(st.Active AS INT),1) = 1);

/* ── PREVIEW ── */
SELECT d.StaffId, ISNULL(s.Name, N'(no staff record)'), d.SourceWeek, d.Mon, d.Tue, d.Wed, d.Thu, d.Fri
  FROM #def d LEFT JOIN dbo.Staff s ON s.Id = d.StaffId
 ORDER BY s.Name;

SELECT N'TOTALS', (SELECT COUNT(*) FROM #def) AS People,
       (SELECT COUNT(*) FROM #def WHERE SourceWeek = @Base) AS FromBaseWeek,
       (SELECT COUNT(*) FROM #def WHERE SourceWeek = @MeganWeek) AS FromMeganWeek;

/* Warn if a source week has nothing saved at all: it would silently produce an empty default. */
IF NOT EXISTS (SELECT 1 FROM dbo.StaffSchedule WHERE WeekStart = @Base AND StaffId > 0)
    SELECT N'WARNING: no saved shifts for the week of ' + @Base + N'. Check the date, or save that week on the scheduler first.';
IF NOT EXISTS (SELECT 1 FROM dbo.StaffSchedule WHERE WeekStart = @MeganWeek AND StaffId = @MeganId)
    SELECT N'WARNING: Megan has no saved shifts for the week of ' + @MeganWeek + N', so she is NOT in the default.';

IF @Apply = 0
BEGIN
    SELECT N'PREVIEW ONLY: nothing was changed. Set @Apply = 1 (near the top) and run again to write.';
    RETURN;
END

/* Never wipe the saved default and then write nothing. */
IF NOT EXISTS (SELECT 1 FROM #def)
BEGIN
    SELECT N'STOPPED: there is nothing to save (see the WARNING lines above), so the saved default was left alone.';
    RETURN;
END

/* What is saved right now, so a replaced default is on record in the output. */
SELECT N'BEFORE', COUNT(*) AS PeopleSaved, ISNULL(MIN(NULLIF(SourceWeek,N'')), N'(no source week)') AS FirstSource
  FROM dbo.StaffScheduleDefault;

/* ── WRITE ── one transaction: all of it, or none of it.
   The saved default is REPLACED, not merged: afterwards it holds exactly the people in the
   preview, whatever was saved before (a stray "Update saved schedule" from the wrong week,
   or someone who has left, cannot linger). */
BEGIN TRAN;
    DELETE FROM dbo.StaffScheduleDefault;
    INSERT INTO dbo.StaffScheduleDefault (StaffId, Mon, Tue, Wed, Thu, Fri, SourceWeek, UpdatedBy)
    SELECT StaffId, Mon, Tue, Wed, Thu, Fri, SourceWeek, N'seed script' FROM #def;
COMMIT;

/* ── PROOF ── read back from the real table. */
SELECT N'SAVED', COUNT(*) AS PeopleInDefault FROM dbo.StaffScheduleDefault;
SELECT d.StaffId, s.Name, d.SourceWeek, d.Mon, d.Tue, d.Wed, d.Thu, d.Fri
  FROM dbo.StaffScheduleDefault d LEFT JOIN dbo.Staff s ON s.Id = d.StaffId ORDER BY s.Name;
