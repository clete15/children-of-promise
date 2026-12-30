/* Whose weighted score changes when the family record stops overriding the application
   (Dec 2026). READ-ONLY: changes nothing. Run in the portal SQL box.

   The Weighted Eligibility form and score used to read the family record
   (ChildRiskFactors) on top of the pre-enrollment application. They now read the
   application, then the enrollment row, then the Parent Interview only. A filed PDF keeps
   its printed total until someone presses Rebuild form; this lists who would change.

   1. Answers where the family record DISAGREES with the linked application
      (both filled in, different). These are the staff corrections that stop applying.
   2. Children whose family record answers were typed by staff and who have NO linked
      application at all: nothing in the application to fall back on, so these answers
      only count if the Parent Interview or enrollment row says the same. */

/* 1. Disagreements with the linked application */
SELECT e.Last_Name, e.First_Name, v.Question,
       v.FamilyRecord AS FamilyRecordSays, v.Application AS ApplicationSays,
       r.Source, r.UpdatedBy, CONVERT(NVARCHAR(16), r.UpdatedAt, 120) AS UpdatedAt
FROM dbo.ChildRiskFactors r
JOIN rptMasterEnrollment e ON e.Id = r.StudentId
JOIN PreEnrollment p ON p.Id = e.PreEnrollmentId
CROSS APPLY (VALUES
    (N'Homeless', r.Homeless, p.Homeless), (N'FosterAdopted', r.FosterAdopted, p.FosterAdopted),
    (N'IEP', r.IEP, p.IEP), (N'EarlyIntervention', r.EarlyIntervention, p.EarlyIntervention),
    (N'AbuseHistory', r.AbuseHistory, p.AbuseHistory), (N'MentalIllness', r.MentalIllness, p.MentalIllness),
    (N'DcfsInvolvement', r.DcfsInvolvement, p.DcfsInvolvement), (N'SubstanceAbuse', r.SubstanceAbuse, p.SubstanceAbuse),
    (N'CaregiverOther', r.CaregiverOther, p.CaregiverOther), (N'FamilyDeath', r.FamilyDeath, p.FamilyDeath),
    (N'LowBirthWeight', r.LowBirthWeight, p.LowBirthWeight), (N'ParentIncarcerated', r.ParentIncarcerated, p.ParentIncarcerated),
    (N'TeenParent', r.TeenParent, p.TeenParent), (N'NoHSDiploma', r.NoHSDiploma, p.NoHSDiploma),
    (N'BornOutsideUS', r.BornOutsideUS, p.BornOutsideUS), (N'NonEnglishHome', r.NonEnglishHome, p.NonEnglishHome),
    (N'ActiveMilitary', r.ActiveMilitary, p.ActiveMilitary), (N'LivingSituation', r.LivingSituation, p.LivingSituation),
    (N'BrightpointSubsidy', r.BrightpointSubsidy, p.BrightpointSubsidy), (N'PriorEarlyLearning', r.PriorEarlyLearning, p.PriorEarlyLearning),
    (N'ScreeningDelayNoEi', r.ScreeningDelayNoEi, p.ScreeningDelayNoEi), (N'ParentEll', r.ParentEll, p.ParentEll),
    (N'IncomeBelow50Fpl', r.IncomeBelow50Fpl, p.IncomeBelow50Fpl)
) AS v(Question, FamilyRecord, Application)
WHERE NULLIF(LTRIM(RTRIM(ISNULL(v.FamilyRecord, N''))), N'') IS NOT NULL
  AND NULLIF(LTRIM(RTRIM(ISNULL(v.Application, N''))), N'') IS NOT NULL
  AND LTRIM(RTRIM(v.FamilyRecord)) <> LTRIM(RTRIM(v.Application))
ORDER BY e.Last_Name, e.First_Name, v.Question;

/* 2. Staff-typed family answers on children with no linked application */
SELECT e.Last_Name, e.First_Name, r.Source, r.UpdatedBy, CONVERT(NVARCHAR(16), r.UpdatedAt, 120) AS UpdatedAt,
       (SELECT COUNT(*) FROM ParentInterviews pi WHERE pi.StudentId = e.Id) AS InterviewRows
FROM dbo.ChildRiskFactors r
JOIN rptMasterEnrollment e ON e.Id = r.StudentId
WHERE e.PreEnrollmentId IS NULL
  AND ISNULL(r.Source, N'') <> N'application'
ORDER BY e.Last_Name, e.First_Name;
