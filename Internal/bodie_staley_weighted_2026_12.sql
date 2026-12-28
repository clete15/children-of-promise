/* Bodie Staley - Weighted Eligibility answers (Dec 2026)

   Sets two answers on his family record (dbo.ChildRiskFactors), the record the
   Weighted Eligibility form reads first:
     PriorEarlyLearning = 'No'   -> scores "No prior formal early-learning program" (5)
     EarlyIntervention  = 'Yes'  -> sibling in special education (learning disability) (5)
   Every other answer is left exactly as it is.

   Run in the portal SQL box. It changes nothing unless exactly one ACTIVE child named
   Bodie Staley is found. AFTER it runs, the points do not change until his PDF is
   rebuilt: Weighted Eligibility tab -> Bodie's row -> Rebuild form. */

SET NOCOUNT ON;
DECLARE @id INT, @n INT;
SELECT @n = COUNT(*), @id = MAX(Id)
FROM rptMasterEnrollment
WHERE LTRIM(RTRIM(First_Name)) = 'Bodie' AND LTRIM(RTRIM(Last_Name)) = 'Staley'
  AND CAST(Active AS NVARCHAR(10)) IN (N'Yes', N'YES', N'1', N'True');

IF @n <> 1
BEGIN
    SELECT 'NOT CHANGED: found ' + CAST(@n AS VARCHAR(5)) + ' active Bodie Staley records (need exactly 1)' AS Result;
    RETURN;
END

IF EXISTS (SELECT 1 FROM dbo.ChildRiskFactors WHERE StudentId = @id)
    UPDATE dbo.ChildRiskFactors
       SET PriorEarlyLearning = N'No', EarlyIntervention = N'Yes',
           UpdatedAt = SYSDATETIME(), UpdatedBy = N'SQL: Bodie weighted eligibility Dec 2026'
     WHERE StudentId = @id;
ELSE
    INSERT INTO dbo.ChildRiskFactors (StudentId, PriorEarlyLearning, EarlyIntervention, Source, UpdatedBy)
    VALUES (@id, N'No', N'Yes', N'staff', N'SQL: Bodie weighted eligibility Dec 2026');

-- Verify: should show No / Yes for Bodie.
SELECT e.Id, e.First_Name, e.Last_Name, r.PriorEarlyLearning, r.EarlyIntervention, r.UpdatedAt, r.UpdatedBy
FROM rptMasterEnrollment e
JOIN dbo.ChildRiskFactors r ON r.StudentId = e.Id
WHERE e.Id = @id;
