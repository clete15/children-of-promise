/* READ-ONLY. Which enrolled children have BLANK fields on their enrollment record
   (rptMasterEnrollment) that the family's pre-enrollment application or Parent Interview
   could fill. Nothing is changed. Run it in the portal SQL box and send the results.

   Only CERTAIN application matches are used here: the stored link, or exact child name +
   birth date. A name-only match is not trusted to fill a master record.

   Columns: the enrollment value | what the application says | what the interview says.
   A row appears only when the enrollment value is blank and another source has one. */
SET NOCOUNT ON;

SELECT x.Id, x.Child, x.Program,
       x.LinkStatus,
       x.Income_Master, x.Income_App, x.Income_Interview,
       x.Size_Master, x.Size_App, x.Size_Interview,
       x.Benefits_Master, x.Benefits_App, x.Benefits_Interview,
       x.Language_Master, x.Language_App, x.Language_Interview,
       x.City_Master, x.City_App,
       x.IEP_Master, x.IEP_App,
       x.Military_Master, x.Military_App, x.Military_Interview
FROM (
    SELECT e.Id,
           LEFT(LTRIM(RTRIM(ISNULL(e.First_Name,'') + ' ' + ISNULL(e.Last_Name,''))), 40) AS Child,
           ISNULL(e.PFA_PI_na,'') AS Program,
           CASE WHEN e.PreEnrollmentId IS NOT NULL THEN 'linked #' + CAST(e.PreEnrollmentId AS VARCHAR(12))
                WHEN a.Id IS NOT NULL THEN 'CAN LINK #' + CAST(a.Id AS VARCHAR(12))
                ELSE 'no application' END AS LinkStatus,
           LEFT(ISNULL(CAST(e.HouseholdIncome AS NVARCHAR(40)),''), 12) AS Income_Master,
           LEFT(ISNULL(CAST(a.HouseholdIncome AS NVARCHAR(40)),''), 12) AS Income_App,
           LEFT(ISNULL(v.Income,''), 12) AS Income_Interview,
           ISNULL(CAST(e.HouseholdSize AS VARCHAR(6)),'') AS Size_Master,
           ISNULL(CAST(a.HouseholdSize AS VARCHAR(6)),'') AS Size_App,
           LEFT(ISNULL(v.HouseholdSize,''), 6) AS Size_Interview,
           LEFT(ISNULL(e.PublicBenefits,''), 30) AS Benefits_Master,
           LEFT(ISNULL(a.PublicBenefits,''), 30) AS Benefits_App,
           LEFT(ISNULL(v.PublicPrograms,''), 40) AS Benefits_Interview,
           LEFT(ISNULL(e.HomeLanguage,''), 20) AS Language_Master,
           LEFT(ISNULL(a.HomeLanguage,''), 20) AS Language_App,
           LEFT(ISNULL(NULLIF(v.PreferredLanguage,''), v.Parent1Language), 20) AS Language_Interview,
           LEFT(ISNULL(e.City_Town,''), 20) AS City_Master,
           LEFT(ISNULL(a.City,''), 20) AS City_App,
           LEFT(ISNULL(CAST(e.IEP AS NVARCHAR(10)),''), 6) AS IEP_Master,
           LEFT(ISNULL(a.IEP,''), 6) AS IEP_App,
           LEFT(ISNULL(CAST(e.Military AS NVARCHAR(10)),''), 6) AS Military_Master,
           LEFT(ISNULL(a.ActiveMilitary,''), 6) AS Military_App,
           LEFT(ISNULL(v.ActiveMilitary,''), 6) AS Military_Interview,
           -- what is blank on the master record AND known elsewhere
           CASE WHEN e.PreEnrollmentId IS NULL AND a.Id IS NOT NULL THEN 1 ELSE 0 END
         + CASE WHEN NULLIF(LTRIM(CAST(ISNULL(e.HouseholdIncome,'') AS NVARCHAR(40))),'') IS NULL
                 AND (NULLIF(LTRIM(CAST(ISNULL(a.HouseholdIncome,'') AS NVARCHAR(40))),'') IS NOT NULL OR NULLIF(v.Income,'') IS NOT NULL) THEN 1 ELSE 0 END
         + CASE WHEN ISNULL(e.HouseholdSize,0) = 0 AND (ISNULL(a.HouseholdSize,0) > 0 OR NULLIF(v.HouseholdSize,'') IS NOT NULL) THEN 1 ELSE 0 END
         + CASE WHEN NULLIF(LTRIM(ISNULL(e.PublicBenefits,'')),'') IS NULL
                 AND (NULLIF(LTRIM(ISNULL(a.PublicBenefits,'')),'') IS NOT NULL OR NULLIF(v.PublicPrograms,'[]') IS NOT NULL) THEN 1 ELSE 0 END
         + CASE WHEN NULLIF(LTRIM(ISNULL(e.HomeLanguage,'')),'') IS NULL
                 AND (NULLIF(LTRIM(ISNULL(a.HomeLanguage,'')),'') IS NOT NULL OR NULLIF(v.PreferredLanguage,'') IS NOT NULL OR NULLIF(v.Parent1Language,'') IS NOT NULL) THEN 1 ELSE 0 END
         + CASE WHEN NULLIF(LTRIM(ISNULL(e.City_Town,'')),'') IS NULL AND NULLIF(LTRIM(ISNULL(a.City,'')),'') IS NOT NULL THEN 1 ELSE 0 END
         + CASE WHEN NULLIF(LTRIM(CAST(ISNULL(e.IEP,'') AS NVARCHAR(10))),'') IS NULL AND NULLIF(LTRIM(ISNULL(a.IEP,'')),'') IS NOT NULL THEN 1 ELSE 0 END
         + CASE WHEN NULLIF(LTRIM(CAST(ISNULL(e.Military,'') AS NVARCHAR(10))),'') IS NULL
                 AND (NULLIF(LTRIM(ISNULL(a.ActiveMilitary,'')),'') IS NOT NULL OR NULLIF(v.ActiveMilitary,'') IS NOT NULL) THEN 1 ELSE 0 END
           AS Gaps
    FROM dbo.rptMasterEnrollment e
    OUTER APPLY (
        -- certain matches only: the stored link, else exact name + birth date (newest)
        SELECT TOP 1 m.* FROM (
            SELECT 1 AS pri, p.Id, p.HouseholdIncome, p.HouseholdSize, p.PublicBenefits, p.HomeLanguage, p.City, p.IEP, p.ActiveMilitary
            FROM dbo.PreEnrollment p WHERE p.Id = e.PreEnrollmentId
            UNION ALL
            SELECT 2, p.Id, p.HouseholdIncome, p.HouseholdSize, p.PublicBenefits, p.HomeLanguage, p.City, p.IEP, p.ActiveMilitary
            FROM dbo.PreEnrollment p
            WHERE LOWER(LTRIM(RTRIM(p.ChildName))) = LOWER(LTRIM(RTRIM(e.First_Name + ' ' + e.Last_Name)))
              AND TRY_CONVERT(date, p.ChildBirthDate) = TRY_CONVERT(date, e.Birth_date)
        ) m ORDER BY m.pri, m.Id DESC
    ) a
    OUTER APPLY (
        SELECT TOP 1
            ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.income') END,'') AS Income,
            ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.householdSize') END,'') AS HouseholdSize,
            ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_QUERY(pi.FormData,'$.publicPrograms') END,'') AS PublicPrograms,
            ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.parent1Language') END,'') AS Parent1Language,
            ISNULL(CASE WHEN ISJSON(pi.FormData)=1 THEN JSON_VALUE(pi.FormData,'$.activeMilitary') END,'') AS ActiveMilitary,
            ISNULL(pi.PreferredLanguage,'') AS PreferredLanguage
        FROM dbo.ParentInterviews pi
        WHERE pi.StudentId = e.Id AND NULLIF(pi.FormData,'') IS NOT NULL
        ORDER BY ISNULL(pi.UpdatedAt, pi.CreatedAt) DESC, pi.Id DESC
    ) v
    WHERE UPPER(LTRIM(RTRIM(ISNULL(CAST(e.Active AS NVARCHAR(10)),'')))) = 'YES'
) x
WHERE x.Gaps > 0
ORDER BY x.Program, x.Child;

-- Totals, so the size of the job is clear at a glance.
SELECT COUNT(*) AS ActiveChildren,
       SUM(CASE WHEN e.PreEnrollmentId IS NULL THEN 1 ELSE 0 END) AS NotLinkedToApplication,
       SUM(CASE WHEN NULLIF(LTRIM(CAST(ISNULL(e.HouseholdIncome,'') AS NVARCHAR(40))),'') IS NULL THEN 1 ELSE 0 END) AS NoIncome,
       SUM(CASE WHEN ISNULL(e.HouseholdSize,0) = 0 THEN 1 ELSE 0 END) AS NoHouseholdSize,
       SUM(CASE WHEN NULLIF(LTRIM(ISNULL(e.HomeLanguage,'')),'') IS NULL THEN 1 ELSE 0 END) AS NoHomeLanguage,
       SUM(CASE WHEN NULLIF(LTRIM(ISNULL(e.City_Town,'')),'') IS NULL THEN 1 ELSE 0 END) AS NoCity
FROM dbo.rptMasterEnrollment e
WHERE UPPER(LTRIM(RTRIM(ISNULL(CAST(e.Active AS NVARCHAR(10)),'')))) = 'YES';
