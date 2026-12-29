/* Who is still missing signatures (Dec 2026). READ-ONLY: changes nothing.
   Run in the portal SQL box. Active PI children only, school year 2026-2027.

   1. PARENT INTERVIEW - one row per child. "Status" is what the roster shows:
        scan / signed = green, unsigned = amber draft, none = no interview at all.
   2. SCREENING RESULTS SHARED - a Beg ASQ / Beg ASE is "shared" only when BOTH the
        parent and the teacher have signed the scored summary (ChildSignatures roles
        'parent' and 'staff'). Lists every child missing either signature. */

DECLARE @yr NVARCHAR(20) = N'2026-2027';

/* 1. Parent Interview */
SELECT e.Last_Name, e.First_Name,
       CASE
         WHEN EXISTS (SELECT 1 FROM ChildFiles f WHERE f.StudentId=e.Id AND f.FormField='ParentInterview' AND f.Kind='interviewform') THEN 'scan'
         WHEN EXISTS (SELECT 1 FROM ChildSignatures s WHERE s.StudentId=e.Id AND s.FormField='ParentInterview' AND s.Role='parent') THEN 'signed'
         WHEN EXISTS (SELECT 1 FROM ParentInterviews p WHERE p.StudentId=e.Id AND NULLIF(LTRIM(RTRIM(CAST(ISNULL(p.ParentSignature,'') AS NVARCHAR(MAX)))),'') IS NOT NULL) THEN 'signed'
         WHEN EXISTS (SELECT 1 FROM ParentInterviews p WHERE p.StudentId=e.Id) THEN 'UNSIGNED draft'
         ELSE 'NONE' END AS InterviewStatus
FROM rptMasterEnrollment e
WHERE e.PFA_PI_na='PI' AND e.Active IN ('Yes','YES')
ORDER BY InterviewStatus DESC, e.Last_Name, e.First_Name;

/* 2. Screening results shared: missing signature(s) */
SELECT e.Last_Name, e.First_Name, x.FormField AS Screening,
       CASE WHEN p.Id IS NULL THEN 'parent' ELSE '' END AS MissingParent,
       CASE WHEN t.Id IS NULL THEN 'teacher' ELSE '' END AS MissingTeacher
FROM rptMasterEnrollment e
CROSS JOIN (SELECT 'BegASQ' AS FormField UNION ALL SELECT 'BegASE') x
LEFT JOIN ChildSignatures p ON p.StudentId=e.Id AND p.SchoolYear=@yr AND p.FormField=x.FormField AND p.Role='parent'
LEFT JOIN ChildSignatures t ON t.StudentId=e.Id AND t.SchoolYear=@yr AND t.FormField=x.FormField AND t.Role='staff'
WHERE e.PFA_PI_na='PI' AND e.Active IN ('Yes','YES')
  AND (p.Id IS NULL OR t.Id IS NULL)
ORDER BY e.Last_Name, e.First_Name, x.FormField;
