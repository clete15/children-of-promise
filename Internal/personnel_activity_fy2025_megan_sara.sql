-- ESTIMATES for Megan and Sara on the FY 2025-26 Personnel Activity sheet (months with no signed form).
-- Each estimate is flagged in the row's "est" map, so the sheet shows it YELLOW. Typing the real
-- figure over a yellow cell clears the flag.
--
-- Megan (Operational): her known months follow the same 30 h base x $20.49 pattern as Keyona and
--   Lindsey (Feb/Apr/May/Dec 614.70 = 30 h; Mar/Jun/Jul 676.17 = 33 h). Missing months use the
--   hours those two have in the same months:
--     Oct 34.5 h = 706.91   Nov 28.5 h = 583.97   Jan 31.5 h = 645.44
-- Sara (Operational and Admin): average of her other ten months (Oct-Dec, Feb, Apr-Sep).
--     Operational Jan, Mar = 744.65      Admin Jan, Mar = 55.45
--
-- Only fills cells that are EMPTY, and only flags the cells it fills. Never overwrites a figure.
-- Run on the VPS database (CofPMillstadt). Refuses to run if the row order on the sheet changed.
SET NOCOUNT ON;
DECLARE @j NVARCHAR(MAX) = (SELECT DataJson FROM dbo.MonthlyReporting WHERE Book=N'personnel' AND FiscalYear=N'2025');
IF @j IS NULL
    SELECT 'NOT UPDATED: no FY2025 personnel sheet found.' AS Result;
ELSE IF NOT (JSON_VALUE(@j,'$.operational[3].name')=N'Megan'
   AND JSON_VALUE(@j,'$.operational[10].name')=N'Sara Holliday- Operational'
   AND JSON_VALUE(@j,'$.admin[0].name')=N'Sara Holliday-Admin')
    SELECT 'NOT UPDATED: staff rows are not in the expected order. Nothing changed.' AS Result;
ELSE
BEGIN
    DECLARE @filled INT = 0;
    -- Make sure each row has an "est" object to add flags to.
    IF JSON_QUERY(@j,'$.operational[3].est') IS NULL  SET @j = JSON_MODIFY(@j,'$.operational[3].est', JSON_QUERY(N'{}'));
    IF JSON_QUERY(@j,'$.operational[10].est') IS NULL SET @j = JSON_MODIFY(@j,'$.operational[10].est', JSON_QUERY(N'{}'));
    IF JSON_QUERY(@j,'$.admin[0].est') IS NULL        SET @j = JSON_MODIFY(@j,'$.admin[0].est', JSON_QUERY(N'{}'));

    -- Megan, Operational
    IF ISNULL(JSON_VALUE(@j,'$.operational[3].cells."10"'),'') = ''
    BEGIN SET @j = JSON_MODIFY(JSON_MODIFY(@j,'$.operational[3].cells."10"','706.91'),'$.operational[3].est."10"',CAST(1 AS BIT)); SET @filled += 1; END
    IF ISNULL(JSON_VALUE(@j,'$.operational[3].cells."11"'),'') = ''
    BEGIN SET @j = JSON_MODIFY(JSON_MODIFY(@j,'$.operational[3].cells."11"','583.97'),'$.operational[3].est."11"',CAST(1 AS BIT)); SET @filled += 1; END
    IF ISNULL(JSON_VALUE(@j,'$.operational[3].cells."1"'),'') = ''
    BEGIN SET @j = JSON_MODIFY(JSON_MODIFY(@j,'$.operational[3].cells."1"','645.44'),'$.operational[3].est."1"',CAST(1 AS BIT)); SET @filled += 1; END

    -- Sara, Operational
    IF ISNULL(JSON_VALUE(@j,'$.operational[10].cells."1"'),'') = ''
    BEGIN SET @j = JSON_MODIFY(JSON_MODIFY(@j,'$.operational[10].cells."1"','744.65'),'$.operational[10].est."1"',CAST(1 AS BIT)); SET @filled += 1; END
    IF ISNULL(JSON_VALUE(@j,'$.operational[10].cells."3"'),'') = ''
    BEGIN SET @j = JSON_MODIFY(JSON_MODIFY(@j,'$.operational[10].cells."3"','744.65'),'$.operational[10].est."3"',CAST(1 AS BIT)); SET @filled += 1; END

    -- Sara, Admin
    IF ISNULL(JSON_VALUE(@j,'$.admin[0].cells."1"'),'') = ''
    BEGIN SET @j = JSON_MODIFY(JSON_MODIFY(@j,'$.admin[0].cells."1"','55.45'),'$.admin[0].est."1"',CAST(1 AS BIT)); SET @filled += 1; END
    IF ISNULL(JSON_VALUE(@j,'$.admin[0].cells."3"'),'') = ''
    BEGIN SET @j = JSON_MODIFY(JSON_MODIFY(@j,'$.admin[0].cells."3"','55.45'),'$.admin[0].est."3"',CAST(1 AS BIT)); SET @filled += 1; END

    IF @filled = 0
        SELECT 'NOTHING TO FILL: those cells already have figures.' AS Result;
    ELSE IF ISJSON(@j) <> 1
        SELECT 'NOT UPDATED: result was not valid JSON. Nothing changed.' AS Result;
    ELSE
    BEGIN
        UPDATE dbo.MonthlyReporting
           SET DataJson = @j, Version = Version + 1, UpdatedAt = SYSDATETIME(), UpdatedBy = N'estimates (Megan, Sara)'
         WHERE Book=N'personnel' AND FiscalYear=N'2025';
        SELECT 'UPDATED: ' + CAST(@filled AS VARCHAR(10)) + ' estimated cells filled (yellow).' AS Result;
    END
END
GO
SELECT Version, UpdatedBy,
       JSON_QUERY(DataJson,'$.operational[3].cells')  AS MeganCells,  JSON_QUERY(DataJson,'$.operational[3].est')  AS MeganEst,
       JSON_QUERY(DataJson,'$.operational[10].cells') AS SaraOpCells, JSON_QUERY(DataJson,'$.operational[10].est') AS SaraOpEst,
       JSON_QUERY(DataJson,'$.admin[0].cells')        AS SaraAdmCells, JSON_QUERY(DataJson,'$.admin[0].est')       AS SaraAdmEst
  FROM dbo.MonthlyReporting WHERE Book=N'personnel' AND FiscalYear=N'2025';
