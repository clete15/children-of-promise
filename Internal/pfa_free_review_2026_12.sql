-- READ ONLY. Changes nothing. Run in the portal SQL box (or SSMS on the VPS, DB CofPMillstadt).
--
-- Why: the app marks every PFA child Free automatically. ISBE's Certification of Eligibility
-- handbook (isbe.net/Documents/G-Cert-Elig.pdf) says children in Illinois-funded pre-kindergarten
-- programs are NOT categorically eligible for free meals, and the CACFP Pre-K fact sheet
-- (isbe.net/Documents/pre-k_fs.pdf) requires a Household Eligibility Application for every child
-- claimed free or reduced. Waiting on the ISBE CACFP consultant to confirm before changing the rule.
--
-- Lists every ACTIVE PFA child with what their meal status would be WITHOUT the PFA rule, using
-- the app's other tests unchanged: any public benefit, Foster, or Military = Free; otherwise income
-- against the USDA 2026-27 lines (in force since July 1, 2026), the same figures as server.js.
-- A blank income counts as Paid, exactly as the app does.
--
-- "FreeOnlyBecausePFA = YES" is the list that matters: Free today only because they are in PFA.
SELECT
    e.Last_Name, e.First_Name, ISNULL(c.Room, CAST(e.RoomNumber AS NVARCHAR(20))) AS Room,
    e.F_R_P_Food                                   AS StatusNow,
    x.WithoutPfaRule,
    CASE WHEN e.F_R_P_Food = 'Free' AND x.WithoutPfaRule <> 'Free' THEN 'YES' ELSE '' END AS FreeOnlyBecausePFA,
    x.Reason,
    ISNULL(e.PublicBenefits, '')                   AS PublicBenefits,
    e.Category                                     AS PayType,
    e.Military,
    e.HouseholdIncome, e.HouseholdSize,
    CASE WHEN ISNULL(e.ProofOfIncomeUploaded, 0) = 1 THEN 'Yes' ELSE 'No' END AS ProofOfIncomeOnFile
FROM rptMasterEnrollment e
LEFT JOIN dimClassrooms c ON c.RoomNumber = e.RoomNumber
CROSS APPLY (SELECT
    inc  = ISNULL(TRY_CAST(REPLACE(REPLACE(CAST(e.HouseholdIncome AS NVARCHAR(50)), ',', ''), '$', '') AS DECIMAL(12,2)), 100000),
    size = CASE WHEN ISNULL(TRY_CAST(CAST(e.HouseholdSize AS NVARCHAR(20)) AS INT), 1) < 1 THEN 1
                WHEN ISNULL(TRY_CAST(CAST(e.HouseholdSize AS NVARCHAR(20)) AS INT), 1) > 8 THEN 8
                ELSE ISNULL(TRY_CAST(CAST(e.HouseholdSize AS NVARCHAR(20)) AS INT), 1) END
) h
CROSS APPLY (SELECT
    freeLine    = CHOOSE(h.size, 20748, 28132, 35516, 42900, 50284, 57668, 65052, 72436),
    reducedLine = CHOOSE(h.size, 29526, 40034, 50542, 61050, 71558, 82066, 92574, 103082)
) t
CROSS APPLY (SELECT
    WithoutPfaRule = CASE
        WHEN ISNULL(e.PublicBenefits, '') <> ''          THEN 'Free'
        WHEN e.Category = 'Foster'                       THEN 'Free'
        WHEN e.Military IN ('Yes', 'YES')                THEN 'Free'
        WHEN h.inc <= t.freeLine                         THEN 'Free'
        WHEN h.inc <= t.reducedLine                      THEN 'Reduced'
        ELSE 'Paid' END,
    Reason = CASE
        WHEN ISNULL(e.PublicBenefits, '') <> ''          THEN 'Public benefit on file'
        WHEN e.Category = 'Foster'                       THEN 'Foster'
        WHEN e.Military IN ('Yes', 'YES')                THEN 'Military'
        WHEN ISNULL(CAST(e.HouseholdIncome AS NVARCHAR(50)), '') = '' THEN 'No income on file (counts as Paid)'
        WHEN h.inc <= t.freeLine                         THEN 'Income at/below free line'
        WHEN h.inc <= t.reducedLine                      THEN 'Income at/below reduced line'
        ELSE 'Income above reduced line' END
) x
WHERE e.PFA_PI_na = 'PFA' AND e.Active IN ('Yes', 'YES')
ORDER BY CASE WHEN e.F_R_P_Food = 'Free' AND x.WithoutPfaRule <> 'Free' THEN 0 ELSE 1 END, e.Last_Name, e.First_Name;
