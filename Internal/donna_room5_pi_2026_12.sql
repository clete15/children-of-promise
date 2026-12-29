/* Donna Nier: second PI teacher in room 5 "2 Year Olds PI" with Molly, 9:30-12:00 (Dec 2026).
   Outside PI she stays the Toddler teacher in room 4 "Toddlers / 2 Year Olds INCCRA"
   (same building as Molly), so her PRIMARY room is left alone and only her SECOND
   classroom is pointed at room 5. That link is what CB4 reads to list her in the room.

   Her CB4 "PI hours" are set to 9:30-12:00 Mon-Fri, so CB4 counts her for exactly the
   PI block whatever the Staff Scheduler says about her full shift.

   Run in the portal SQL box. STEP 1 is read-only. */

/* ── STEP 1: look first ──────────────────────────────────────────────────────
   Expect one Donna row (her record may be named "Renee Nier"), primary room 4.
   If her SecondaryRoomNumber is already something other than 5, STEP 2 replaces it. */
SELECT s.Id, s.Name, ISNULL(CAST(s.Active AS INT),1) AS Active,
       s.RoomNumber, rp.Room AS PrimaryRoom, s.SecondaryRoomNumber, rs.Room AS SecondaryRoom
  FROM Staff s
  LEFT JOIN dimClassrooms rp ON rp.RoomNumber = s.RoomNumber
  LEFT JOIN dimClassrooms rs ON rs.RoomNumber = s.SecondaryRoomNumber
 WHERE s.Name IN (N'Donna Nier', N'Renee Nier', N'Molly Ellis')
    OR s.RoomNumber = 5 OR s.SecondaryRoomNumber = 5
 ORDER BY s.Name;

/* ── STEP 2: make the change ─────────────────────────────────────────────── */
DECLARE @donna INT = (SELECT TOP 1 Id FROM Staff
                       WHERE Name IN (N'Donna Nier', N'Renee Nier') AND ISNULL(Active,1) = 1
                       ORDER BY CASE WHEN Name = N'Donna Nier' THEN 0 ELSE 1 END, Id);

UPDATE Staff
   SET SecondaryRoomNumber = 5,
       SecondaryClassroom = (SELECT Room FROM dimClassrooms WHERE RoomNumber = 5),
       UpdatedAt = GETDATE()
 WHERE Id = @donna;

DECLARE @key NVARCHAR(60) = N'cb4hours.' + CAST(@donna AS NVARCHAR(20));
DECLARE @val NVARCHAR(200) = N'9:30-12:00;9:30-12:00;9:30-12:00;9:30-12:00;9:30-12:00';
IF @donna IS NOT NULL
BEGIN
    IF EXISTS (SELECT 1 FROM SiteSettings WHERE SettingKey = @key)
        UPDATE SiteSettings SET SettingValue = @val, UpdatedAt = GETDATE() WHERE SettingKey = @key;
    ELSE
        INSERT INTO SiteSettings (SettingKey, SettingValue) VALUES (@key, @val);
END

/* ── STEP 3: prove it (POST /api/sql says "success" even when a statement failed) ──
   Expect Donna: RoomNumber 4, SecondaryRoomNumber 5 "2 Year Olds PI", and one
   cb4hours row of 9:30-12:00 five times. */
SELECT s.Id, s.Name, s.RoomNumber, s.Classroom, s.SecondaryRoomNumber, s.SecondaryClassroom,
       (SELECT SettingValue FROM SiteSettings WHERE SettingKey = N'cb4hours.' + CAST(s.Id AS NVARCHAR(20))) AS CB4Hours
  FROM Staff s
 WHERE s.Name IN (N'Donna Nier', N'Renee Nier', N'Molly Ellis')
 ORDER BY s.Name;

/* To undo: UPDATE Staff SET SecondaryRoomNumber = NULL, SecondaryClassroom = NULL WHERE Id = <Donna's Id>;
            DELETE FROM SiteSettings WHERE SettingKey = N'cb4hours.<Donna''s Id>'; */
