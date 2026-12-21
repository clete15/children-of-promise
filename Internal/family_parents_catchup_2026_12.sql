/* Catch up the family record: parent/guardian names for every child who has none yet,
   from every place a parent's name is already typed in our database.

   HOW TO RUN (portal SQL box)
     1. Run it as it is. @Apply = 0, so it ONLY SHOWS what it would do. Nothing changes.
     2. Read the preview. If it is right, change @Apply to 1 (search for "DECLARE @Apply") and run it again.
   Safe to run more than once: a child who already has a parent on their family record is
   never touched, and nothing anyone typed is overwritten or deleted.

   WHERE THE NAMES COME FROM, best first (the first one found wins, per child)
     1. the Parent Interview typed into the form   (parent 1 and 2, phone, email, address)
     2. the child's own pre-enrollment application  (stored link, or exact name + birth date)
     3. the permission slip                         (the parent name typed on it)
     4. a parent e-signature on any form            (the name typed when signing)
     5. a PI form signed or shared with the parent  (Family Assessment, Goal Plan, Transition
                                                     Plan, Screening Results "shared with")
     6. an application matched on child name only   (flagged CHECK in the preview)
   Above all of these: STAFF ANSWERS, typed into the list in section 0 (search "STAFF ANSWERS").
   Rejected as names: anything starting "data:" (a drawn signature image), fewer than 3
   characters, and placeholders such as n/a, none, parent, mom, dad, test.

   FAMILIES: children with the same parent name (same spelling, any case) are put in one
   family, and join an existing family whose parent already has that name. Brothers and
   sisters with different last names are therefore grouped by the PARENT, which is the
   point. Check the "Family size" column in the preview for any pair that should not be.

   PREVIEW COLUMNS (the SQL box prints no headers), in order:
     Id | Child | Program | Active | Parent found | Source | Phone | Email | Parent 2 |
     Children in this family | What it will do
   Then: children for whom NO name was found anywhere, and the totals. */

/* ── 0. The family tables (the same definition the server uses; does nothing if they exist) ── */
IF OBJECT_ID(N'dbo.Households', N'U') IS NULL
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
        FirstName NVARCHAR(100) NULL,
        LastName NVARCHAR(100) NULL,
        Relationship NVARCHAR(60) NULL,
        Phone NVARCHAR(40) NULL,
        Email NVARCHAR(200) NULL,
        Employer NVARCHAR(200) NULL,
        WorkPhone NVARCHAR(40) NULL,
        Language NVARCHAR(60) NULL,
        TranslatorNeeded NVARCHAR(10) NULL,
        Source           NVARCHAR(40)  NULL,
        CreatedAt        DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
        UpdatedAt        DATETIME2 NOT NULL DEFAULT SYSDATETIME(),
        UpdatedBy        NVARCHAR(100) NULL
    );
    CREATE INDEX IX_Guardians_Household ON dbo.Guardians (HouseholdId, SortOrder);
END
GO
IF NOT EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='rptMasterEnrollment' AND COLUMN_NAME='HouseholdId')
    ALTER TABLE rptMasterEnrollment ADD HouseholdId INT NULL;
GO

SET NOCOUNT ON;
SET XACT_ABORT ON;

/* ══════════════════════════════════════════════════════════════════════════════
   0 = preview only.   1 = write.
   ══════════════════════════════════════════════════════════════════════════════ */
DECLARE @Apply BIT = 0;

IF OBJECT_ID('tempdb..#need') IS NOT NULL DROP TABLE #need;
IF OBJECT_ID('tempdb..#names') IS NOT NULL DROP TABLE #names;
IF OBJECT_ID('tempdb..#pick') IS NOT NULL DROP TABLE #pick;
IF OBJECT_ID('tempdb..#fam') IS NOT NULL DROP TABLE #fam;
IF OBJECT_ID('tempdb..#map') IS NOT NULL DROP TABLE #map;

/* Children with no parent on their family record: no household, or a household with no
   guardian in it. (Active and inactive: the PI spreadsheet's Exited tab needs them too.) */
SELECT e.Id AS StudentId,
       LTRIM(RTRIM(ISNULL(e.First_Name,'') + ' ' + ISNULL(e.Last_Name,''))) AS Child,
       ISNULL(e.First_Name,'') AS First_Name, ISNULL(e.Last_Name,'') AS Last_Name,
       e.Birth_date, e.PreEnrollmentId,
       ISNULL(e.PFA_PI_na,'') AS Program,
       CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(CAST(e.Active AS NVARCHAR(10)),'')))) = 'YES' THEN 'Yes' ELSE 'No' END AS Active,
       e.HouseholdId
INTO #need
FROM dbo.rptMasterEnrollment e
WHERE NOT EXISTS (SELECT 1 FROM dbo.Guardians g WHERE g.HouseholdId = e.HouseholdId);

CREATE TABLE #names (
    StudentId INT, Pri INT, Source NVARCHAR(80), ParentName NVARCHAR(200),
    Phone NVARCHAR(40), Email NVARCHAR(200), Relationship NVARCHAR(60),
    Address NVARCHAR(300), City NVARCHAR(100), State NVARCHAR(40), Zip NVARCHAR(20),
    Parent2Name NVARCHAR(200), Parent2Phone NVARCHAR(40), Parent2Email NVARCHAR(200),
    SeenAt DATETIME NULL
);

/* 1. The Parent Interview (the newest one with a parent 1 name). */
IF OBJECT_ID(N'dbo.ParentInterviews', N'U') IS NOT NULL
INSERT INTO #names (StudentId, Pri, Source, ParentName, Phone, Email, Relationship, Address, City, State, Zip, Parent2Name, Parent2Phone, Parent2Email, SeenAt)
SELECT x.StudentId, 1, N'Parent Interview', x.P1, x.Ph, x.Em, x.Rel, x.Ad, x.Ci, x.St, x.Zi,
       CASE WHEN x.P2NA IN (N'true', N'1') THEN N'' ELSE x.P2 END, x.P2Ph, x.P2Em, x.At
FROM (
    SELECT pi.StudentId,
           LEFT(LTRIM(RTRIM(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Name') END,''))),200) AS P1,
           LEFT(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Phone') END,''),40) AS Ph,
           LEFT(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Email') END,''),200) AS Em,
           LEFT(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.relationship') END,''),60) AS Rel,
           LEFT(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Address') END,''),300) AS Ad,
           LEFT(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1City') END,''),100) AS Ci,
           LEFT(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1State') END,''),40) AS St,
           LEFT(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Zip') END,''),20) AS Zi,
           LEFT(LTRIM(RTRIM(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent2Name') END,''))),200) AS P2,
           LEFT(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent2Phone') END,''),40) AS P2Ph,
           LEFT(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent2Email') END,''),200) AS P2Em,
           LOWER(ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent2NA') END,'')) AS P2NA,
           ISNULL(pi.UpdatedAt, pi.CreatedAt) AS At,
           ROW_NUMBER() OVER (PARTITION BY pi.StudentId ORDER BY ISNULL(pi.UpdatedAt, pi.CreatedAt) DESC, pi.Id DESC) AS rn
    FROM dbo.ParentInterviews pi
    WHERE pi.StudentId IN (SELECT StudentId FROM #need)
      AND NULLIF(LTRIM(RTRIM(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Name') END)), N'') IS NOT NULL
) x WHERE x.rn = 1;

/* 2 and 6. The pre-enrollment application: certain match (link, or exact name + birth date)
   at priority 2; child-name-only at priority 6, which the preview marks CHECK. */
IF OBJECT_ID(N'dbo.PreEnrollment', N'U') IS NOT NULL
INSERT INTO #names (StudentId, Pri, Source, ParentName, Phone, Email, Relationship, Address, City, State, Zip, Parent2Name, Parent2Phone, Parent2Email, SeenAt)
SELECT y.StudentId, y.Pri, y.Source, y.PName, y.Phone, y.Email, N'', y.Address, y.City, N'', y.Zip, N'', N'', N'', y.SubmittedAt
FROM (
    SELECT n.StudentId, m.Pri,
           CASE WHEN m.Pri = 2 THEN N'Application' ELSE N'Application (child name only) CHECK' END AS Source,
           LEFT(LTRIM(RTRIM(ISNULL(p.FirstName,'') + ' ' + ISNULL(p.LastName,''))),200) AS PName,
           LEFT(ISNULL(p.Phone,''),40) AS Phone, LEFT(ISNULL(p.Email,''),200) AS Email,
           LEFT(ISNULL(p.Address,''),300) AS Address, LEFT(ISNULL(p.City,''),100) AS City, LEFT(ISNULL(p.Zip,''),20) AS Zip,
           p.SubmittedAt,
           ROW_NUMBER() OVER (PARTITION BY n.StudentId ORDER BY m.Pri, p.Id DESC) AS rn
    FROM #need n
    CROSS APPLY (
        SELECT 2 AS Pri, p.Id FROM dbo.PreEnrollment p WHERE p.Id = n.PreEnrollmentId
        UNION ALL
        SELECT 2, p.Id FROM dbo.PreEnrollment p
         WHERE LOWER(LTRIM(RTRIM(p.ChildName))) = LOWER(n.Child)
           AND TRY_CONVERT(date, p.ChildBirthDate) = TRY_CONVERT(date, n.Birth_date)
        UNION ALL
        SELECT 6, p.Id FROM dbo.PreEnrollment p
         WHERE LOWER(LTRIM(RTRIM(p.ChildName))) = LOWER(n.Child)
    ) m
    JOIN dbo.PreEnrollment p ON p.Id = m.Id
    WHERE NULLIF(LTRIM(RTRIM(ISNULL(p.FirstName,'') + ISNULL(p.LastName,''))), N'') IS NOT NULL
) y WHERE y.rn = 1;

/* 3. The permission slip: the parent name typed on it, else a typed (not drawn) signature. */
IF OBJECT_ID(N'dbo.PermissionSlips', N'U') IS NOT NULL
EXEC(N'INSERT INTO #names (StudentId, Pri, Source, ParentName, SeenAt)
SELECT s.StudentId, 3, N''Permission slip'', s.Nm, s.At FROM (
    SELECT StudentId,
           LEFT(LTRIM(RTRIM(CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(ParentName,''''))),'''') IS NOT NULL THEN ParentName
                                 WHEN ISNULL(ParentSignature,'''') NOT LIKE ''data:%'' THEN ParentSignature END)),200) AS Nm,
           ISNULL(UpdatedAt, CreatedAt) AS At,
           ROW_NUMBER() OVER (PARTITION BY StudentId ORDER BY ISNULL(UpdatedAt, CreatedAt) DESC, Id DESC) AS rn
    FROM dbo.PermissionSlips
    WHERE StudentId IN (SELECT StudentId FROM #need)
      AND (NULLIF(LTRIM(RTRIM(ISNULL(ParentName,''''))),'''') IS NOT NULL
           OR (NULLIF(LTRIM(RTRIM(ISNULL(ParentSignature,''''))),'''') IS NOT NULL AND ParentSignature NOT LIKE ''data:%''))
) s WHERE s.rn = 1;');

/* 4. A parent e-signature on any form: the name typed when signing. */
IF OBJECT_ID(N'dbo.ChildSignatures', N'U') IS NOT NULL
EXEC(N'INSERT INTO #names (StudentId, Pri, Source, ParentName, SeenAt)
SELECT s.StudentId, 4, N''Parent e-signature ('' + s.FormField + N'')'', s.Nm, s.SignedAt FROM (
    SELECT StudentId, ISNULL(FormField,'''') AS FormField, LEFT(LTRIM(RTRIM(SignedName)),200) AS Nm, SignedAt,
           ROW_NUMBER() OVER (PARTITION BY StudentId ORDER BY SignedAt DESC, Id DESC) AS rn
    FROM dbo.ChildSignatures
    WHERE Role = N''parent'' AND StudentId IN (SELECT StudentId FROM #need)
      AND NULLIF(LTRIM(RTRIM(ISNULL(SignedName,''''))),'''') IS NOT NULL
) s WHERE s.rn = 1;');

/* 5. PI forms: typed parent signature, or who the screening results were shared with. */
IF OBJECT_ID(N'dbo.PIFamilyAssessments', N'U') IS NOT NULL
EXEC(N'INSERT INTO #names (StudentId, Pri, Source, ParentName) SELECT StudentId, 5, N''Family Assessment signature'', LEFT(LTRIM(RTRIM(ParentSignature)),200)
       FROM dbo.PIFamilyAssessments WHERE StudentId IN (SELECT StudentId FROM #need) AND NULLIF(LTRIM(RTRIM(ISNULL(ParentSignature,''''))),'''') IS NOT NULL;');
IF OBJECT_ID(N'dbo.PIFamilyGoalPlans', N'U') IS NOT NULL
EXEC(N'INSERT INTO #names (StudentId, Pri, Source, ParentName) SELECT StudentId, 5, N''Family Goal Plan signature'', LEFT(LTRIM(RTRIM(ParentSignature)),200)
       FROM dbo.PIFamilyGoalPlans WHERE StudentId IN (SELECT StudentId FROM #need) AND NULLIF(LTRIM(RTRIM(ISNULL(ParentSignature,''''))),'''') IS NOT NULL;');
IF OBJECT_ID(N'dbo.PITransitionPlans', N'U') IS NOT NULL
EXEC(N'INSERT INTO #names (StudentId, Pri, Source, ParentName) SELECT StudentId, 5, N''Transition Plan signature'', LEFT(LTRIM(RTRIM(ParentSignature)),200)
       FROM dbo.PITransitionPlans WHERE StudentId IN (SELECT StudentId FROM #need) AND NULLIF(LTRIM(RTRIM(ISNULL(ParentSignature,''''))),'''') IS NOT NULL;');
IF OBJECT_ID(N'dbo.PIScreeningResultsShared', N'U') IS NOT NULL
EXEC(N'INSERT INTO #names (StudentId, Pri, Source, ParentName) SELECT StudentId, 5, N''Screening results shared with'', LEFT(LTRIM(RTRIM(COALESCE(NULLIF(LTRIM(RTRIM(ISNULL(SharedWith,''''))),''''), ParentSignature))),200)
       FROM dbo.PIScreeningResultsShared WHERE StudentId IN (SELECT StudentId FROM #need)
        AND NULLIF(LTRIM(RTRIM(COALESCE(NULLIF(LTRIM(RTRIM(ISNULL(SharedWith,''''))),''''), ParentSignature, N''''))),'''') IS NOT NULL;');

/* 0. STAFF ANSWERS (Dec 2026). These beat every record above. One row per child, matched on
   the child's name in either order (Kinley's record has first and last swapped), ignoring
   case, spaces and apostrophes. Children with the same parent name land in ONE family.
     - Ja'Kai and Andre Robinson: the same mom. Andre's records name her Jada Williams, so
       Ja'Kai uses that name too and joins Andre's family if he already has one.
     - Kinley and Cole Behrmann: brother and sister, mom Courtney. Her surname was not
       given; Behrmann is assumed. Change it below before running @Apply = 1 if it differs.
   A child who already has a parent on their family record is not touched (see #need). */
DECLARE @StaffAnswers TABLE (ChildKey NVARCHAR(200), ParentName NVARCHAR(200));
INSERT INTO @StaffAnswers (ChildKey, ParentName) VALUES
    (N'jakairobinson',  N'Jada Williams'),
    (N'andrerobinson',  N'Jada Williams'),
    (N'kinleybehrmann', N'Courtney Behrmann'),
    (N'colebehrmann',   N'Courtney Behrmann');
INSERT INTO #names (StudentId, Pri, Source, ParentName, SeenAt)
SELECT n.StudentId, 0, N'Staff answer (Dec 2026)', a.ParentName, GETDATE()
FROM #need n
JOIN @StaffAnswers a
  ON a.ChildKey = REPLACE(REPLACE(LOWER(n.First_Name + n.Last_Name), N'''', N''), N' ', N'')
  OR a.ChildKey = REPLACE(REPLACE(LOWER(n.Last_Name + n.First_Name), N'''', N''), N' ', N'');

/* Not a name: a drawn signature, too short, no letters, or a placeholder. */
DELETE FROM #names
WHERE ParentName IS NULL OR ParentName LIKE N'data:%' OR LEN(LTRIM(RTRIM(ParentName))) < 3
   OR ParentName NOT LIKE N'%[A-Za-z]%'
   OR LOWER(LTRIM(RTRIM(ParentName))) IN (N'n/a', N'na', N'none', N'parent', N'guardian', N'mom', N'dad', N'mother', N'father', N'test', N'unknown', N'parent/guardian');
UPDATE #names SET ParentName = LTRIM(RTRIM(REPLACE(REPLACE(ParentName, N'  ', N' '), N'  ', N' ')));

/* The best name per child, and a family key: the parent's name, case-folded. */
SELECT n.*, LOWER(n.ParentName) AS FamKey
INTO #pick
FROM (
    SELECT nm.*, ROW_NUMBER() OVER (PARTITION BY nm.StudentId ORDER BY nm.Pri, nm.SeenAt DESC) AS rn
    FROM #names nm
) n WHERE n.rn = 1;

/* One row per family key: an existing family whose first parent has that name, else new.
   The contact details come from the best-sourced child in the family. */
SELECT k.FamKey,
       (SELECT TOP 1 g.HouseholdId FROM dbo.Guardians g
         WHERE LOWER(LTRIM(RTRIM(ISNULL(g.FirstName,'') + ' ' + ISNULL(g.LastName,'')))) = k.FamKey COLLATE DATABASE_DEFAULT
         ORDER BY g.HouseholdId) AS ExistingHouseholdId,
       b.ParentName, b.Source, b.Phone, b.Email, b.Relationship, b.Address, b.City, b.State, b.Zip, b.Parent2Name, b.Parent2Phone, b.Parent2Email,
       (SELECT COUNT(*) FROM #pick p2 WHERE p2.FamKey = k.FamKey) AS Kids
INTO #fam
FROM (SELECT DISTINCT FamKey FROM #pick) k
CROSS APPLY (SELECT TOP 1 * FROM #pick p WHERE p.FamKey = k.FamKey ORDER BY p.Pri, p.SeenAt DESC) b;

/* ── PREVIEW ── */
SELECT n.StudentId, LEFT(n.Child,40), n.Program, n.Active,
       LEFT(p.ParentName,40), p.Source, LEFT(ISNULL(f.Phone,''),20), LEFT(ISNULL(f.Email,''),40), LEFT(ISNULL(f.Parent2Name,''),40),
       f.Kids,
       CASE WHEN f.ExistingHouseholdId IS NOT NULL THEN N'join existing family #' + CAST(f.ExistingHouseholdId AS NVARCHAR(12))
            WHEN n.HouseholdId IS NOT NULL THEN N'create family (empty family #' + CAST(n.HouseholdId AS NVARCHAR(12)) + N' left unused)'
            ELSE N'create family' END
FROM #need n
JOIN #pick p ON p.StudentId = n.StudentId
JOIN #fam f ON f.FamKey = p.FamKey
ORDER BY p.FamKey, n.Child;

-- Children for whom no name was found anywhere (staff will need to type these).
SELECT N'NO NAME FOUND', n.StudentId, LEFT(n.Child,40), n.Program, n.Active
FROM #need n WHERE NOT EXISTS (SELECT 1 FROM #pick p WHERE p.StudentId = n.StudentId)
ORDER BY n.Active DESC, n.Program, n.Child;

-- Totals: children needing a parent | names found | staff answers | by source | families
SELECT N'TOTALS', (SELECT COUNT(*) FROM #need) AS NeedParent, (SELECT COUNT(*) FROM #pick) AS NameFound,
       (SELECT COUNT(*) FROM #pick WHERE Pri = 0) AS FromStaffAnswers,
       (SELECT COUNT(*) FROM #pick WHERE Pri = 1) AS FromInterview, (SELECT COUNT(*) FROM #pick WHERE Pri = 2) AS FromApplication,
       (SELECT COUNT(*) FROM #pick WHERE Pri = 3) AS FromPermissionSlip, (SELECT COUNT(*) FROM #pick WHERE Pri = 4) AS FromESignature,
       (SELECT COUNT(*) FROM #pick WHERE Pri = 5) AS FromPiForms, (SELECT COUNT(*) FROM #pick WHERE Pri = 6) AS NameOnlyCheck,
       (SELECT COUNT(*) FROM #fam) AS Families;

IF @Apply = 0
BEGIN
    SELECT N'PREVIEW ONLY: nothing was changed. Set @Apply = 1 and run again to write.';
    RETURN;
END

/* ── WRITE ── one transaction: all of it, or none of it. */
BEGIN TRAN;

    -- New families (no existing family with that parent, and the children have no empty family of their own to reuse).
    CREATE TABLE #map (FamKey NVARCHAR(200), HouseholdId INT);
    MERGE dbo.Households AS t
    USING (SELECT f.* FROM #fam f WHERE f.ExistingHouseholdId IS NULL) AS s
       ON 1 = 0
    WHEN NOT MATCHED THEN
        INSERT (Address, City, State, Zip, UpdatedBy)
        VALUES (NULLIF(s.Address,''), NULLIF(s.City,''), NULLIF(s.State,''), NULLIF(s.Zip,''), N'parent-name catch-up')
    OUTPUT s.FamKey, inserted.Id INTO #map (FamKey, HouseholdId);

    -- Parents for the new families.
    INSERT INTO dbo.Guardians (HouseholdId, SortOrder, FirstName, LastName, Relationship, Phone, Email, Source, UpdatedBy)
    SELECT m.HouseholdId, 1,
           CASE WHEN CHARINDEX(' ', f.ParentName) > 0 THEN LEFT(f.ParentName, LEN(f.ParentName) - CHARINDEX(' ', REVERSE(f.ParentName))) ELSE f.ParentName END,
           CASE WHEN CHARINDEX(' ', f.ParentName) > 0 THEN RIGHT(f.ParentName, CHARINDEX(' ', REVERSE(f.ParentName)) - 1) ELSE NULL END,
           NULLIF(f.Relationship,''), NULLIF(f.Phone,''), NULLIF(f.Email,''), LEFT(f.Source,40), N'parent-name catch-up'
    FROM #map m JOIN #fam f ON f.FamKey = m.FamKey;
    INSERT INTO dbo.Guardians (HouseholdId, SortOrder, FirstName, LastName, Phone, Email, Source, UpdatedBy)
    SELECT m.HouseholdId, 2,
           CASE WHEN CHARINDEX(' ', f.Parent2Name) > 0 THEN LEFT(f.Parent2Name, LEN(f.Parent2Name) - CHARINDEX(' ', REVERSE(f.Parent2Name))) ELSE f.Parent2Name END,
           CASE WHEN CHARINDEX(' ', f.Parent2Name) > 0 THEN RIGHT(f.Parent2Name, CHARINDEX(' ', REVERSE(f.Parent2Name)) - 1) ELSE NULL END,
           NULLIF(f.Parent2Phone,''), NULLIF(f.Parent2Email,''), LEFT(f.Source,40), N'parent-name catch-up'
    FROM #map m JOIN #fam f ON f.FamKey = m.FamKey
    WHERE LEN(ISNULL(f.Parent2Name,'')) >= 3 AND LOWER(f.Parent2Name) <> f.FamKey;

    -- Every child points at their family. A child who already had an (empty) family moves to the
    -- family with their parent in it; the empty one is left in place, unused.
    UPDATE e SET e.HouseholdId = COALESCE(f.ExistingHouseholdId, m.HouseholdId)
    FROM dbo.rptMasterEnrollment e
    JOIN #pick p ON p.StudentId = e.Id
    JOIN #fam f ON f.FamKey = p.FamKey
    LEFT JOIN #map m ON m.FamKey = p.FamKey
    WHERE NOT EXISTS (SELECT 1 FROM dbo.Guardians g WHERE g.HouseholdId = e.HouseholdId);

COMMIT;

/* ── PROOF ── read back from the real tables, not from the temp tables. */
SELECT N'WRITTEN', COUNT(*) AS ChildrenNowWithAParent
FROM dbo.rptMasterEnrollment e
WHERE e.Id IN (SELECT StudentId FROM #pick)
  AND EXISTS (SELECT 1 FROM dbo.Guardians g WHERE g.HouseholdId = e.HouseholdId);
SELECT N'STILL NO PARENT', COUNT(*) AS Children
FROM dbo.rptMasterEnrollment e
WHERE NOT EXISTS (SELECT 1 FROM dbo.Guardians g WHERE g.HouseholdId = e.HouseholdId);
