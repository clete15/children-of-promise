-- Amazon paper-plate orders -> Food Costs, Non-Food Costs column (allowable non-food: plates, napkins, cups,
-- plasticware). Director, Dec 2026. Receipts: Desktop\Sara\Amazon Non Allowable, renamed "Food Cost Amazon <date>.pdf"
-- (dates with two orders also carry the amount). Each row: Amount Paid = Non-Food = the order's Grand Total.
--
-- FY 2025-26 (Oct 2025 - Sep 2026): 7 orders, $963.29
--     2026-02-13  $  97.72  113-7670575-9458606  9" plates
--     2026-04-14  $  97.72  112-7496006-0073847  9" plates
--     2026-04-14  $ 170.08  112-6366002-0613006  6" plates
--     2026-06-14  $ 170.08  111-4504643-6381047  6" plates
--     2026-06-15  $ 108.56  114-1852086-3453035  9" plates
--     2026-08-15  $ 135.65  113-8253100-3141802  9" plates
--     2026-08-16  $ 183.48  114-5262984-5639431  6" plates
-- FY 2026-27 (Oct 2026 - Sep 2027): 4 orders, $479.81
--     2026-10-14  $ 133.92  114-0525373-5902622  9" plates
--     2026-10-14  $ 116.32  114-5966060-6564251  6" plates
--     2026-12-05  $ 119.05  112-3572899-5921065  9" plates  (NOT YET SHIPPED on the invoice: estimated total)
--     2026-12-06  $ 110.52  111-6888755-9706640  6" plates  (NOT YET SHIPPED on the invoice: estimated total)
--
-- Only Amazon rows with the same date + amount are replaced; every other row (Walmart, Instacart, hand-entered)
-- is left alone. If the FY 2026-27 Food Costs sheet does not exist yet it is created with just these rows.
-- Safe to run more than once.
SET NOCOUNT ON;
DECLARE @sets TABLE (fy NVARCHAR(4), rws NVARCHAR(MAX));
INSERT @sets VALUES
(N'2025', N'[{"year":"2026","month":"2","date":"2026-02-13","amountPaid":"97.72","vendor":"Amazon","milk":"","foodCost":"","nonFood":"97.72","nonAllowable":""},{"year":"2026","month":"4","date":"2026-04-14","amountPaid":"97.72","vendor":"Amazon","milk":"","foodCost":"","nonFood":"97.72","nonAllowable":""},{"year":"2026","month":"4","date":"2026-04-14","amountPaid":"170.08","vendor":"Amazon","milk":"","foodCost":"","nonFood":"170.08","nonAllowable":""},{"year":"2026","month":"6","date":"2026-06-14","amountPaid":"170.08","vendor":"Amazon","milk":"","foodCost":"","nonFood":"170.08","nonAllowable":""},{"year":"2026","month":"6","date":"2026-06-15","amountPaid":"108.56","vendor":"Amazon","milk":"","foodCost":"","nonFood":"108.56","nonAllowable":""},{"year":"2026","month":"8","date":"2026-08-15","amountPaid":"135.65","vendor":"Amazon","milk":"","foodCost":"","nonFood":"135.65","nonAllowable":""},{"year":"2026","month":"8","date":"2026-08-16","amountPaid":"183.48","vendor":"Amazon","milk":"","foodCost":"","nonFood":"183.48","nonAllowable":""}]'),
(N'2026', N'[{"year":"2026","month":"10","date":"2026-10-14","amountPaid":"133.92","vendor":"Amazon","milk":"","foodCost":"","nonFood":"133.92","nonAllowable":""},{"year":"2026","month":"10","date":"2026-10-14","amountPaid":"116.32","vendor":"Amazon","milk":"","foodCost":"","nonFood":"116.32","nonAllowable":""},{"year":"2026","month":"12","date":"2026-12-05","amountPaid":"119.05","vendor":"Amazon","milk":"","foodCost":"","nonFood":"119.05","nonAllowable":""},{"year":"2026","month":"12","date":"2026-12-06","amountPaid":"110.52","vendor":"Amazon","milk":"","foodCost":"","nonFood":"110.52","nonAllowable":""}]');

DECLARE @fy NVARCHAR(4), @new NVARCHAR(MAX), @j NVARCHAR(MAX), @kept NVARCHAR(MAX), @all NVARCHAR(MAX), @n INT, @had INT;
DECLARE @result TABLE (FiscalYear NVARCHAR(10), Result NVARCHAR(300));
DECLARE s CURSOR LOCAL FAST_FORWARD FOR SELECT fy, rws FROM @sets ORDER BY fy;
OPEN s; FETCH NEXT FROM s INTO @fy, @new;
WHILE @@FETCH_STATUS = 0
BEGIN
    SET @j = (SELECT DataJson FROM dbo.MonthlyReporting WHERE Book=N'foodcosts' AND FiscalYear=@fy);
    SET @n = (SELECT COUNT(*) FROM OPENJSON(@new));
    IF ISJSON(@new) <> 1
        INSERT @result VALUES (@fy, N'NOT UPDATED: script data is not valid JSON.');
    ELSE IF @j IS NULL
    BEGIN
        INSERT dbo.MonthlyReporting (Book, FiscalYear, DataJson, UpdatedBy)
        VALUES (N'foodcosts', @fy, N'{"rows":' + @new + N'}', N'Amazon non-food load');
        INSERT @result VALUES (@fy, N'CREATED the Food Costs sheet with ' + CAST(@n AS NVARCHAR(10)) + N' Amazon non-food orders.');
    END
    ELSE IF ISJSON(@j) <> 1 OR JSON_QUERY(@j, '$.rows') IS NULL
        INSERT @result VALUES (@fy, N'NOT UPDATED: unexpected sheet format. Nothing changed.');
    ELSE
    BEGIN
        -- drop any earlier copy of these same Amazon orders, keep everything else in its original order
        SET @kept = (SELECT STRING_AGG(CAST(e.[value] AS NVARCHAR(MAX)), N',') WITHIN GROUP (ORDER BY CAST(e.[key] AS INT))
                       FROM OPENJSON(@j, '$.rows') e
                      WHERE NOT (JSON_VALUE(e.[value], '$.vendor') = N'Amazon'
                             AND EXISTS (SELECT 1 FROM OPENJSON(@new) r
                                          WHERE JSON_VALUE(r.[value], '$.date') = JSON_VALUE(e.[value], '$.date')
                                            AND CAST(JSON_VALUE(r.[value], '$.amountPaid') AS DECIMAL(12,2))
                                              = TRY_CAST(JSON_VALUE(e.[value], '$.amountPaid') AS DECIMAL(12,2)))));
        SET @had = (SELECT COUNT(*) FROM OPENJSON(@j, '$.rows')) - (SELECT COUNT(*) FROM OPENJSON(N'[' + ISNULL(@kept, N'') + N']'));
        SET @all = N'[' + ISNULL(@kept + N',', N'') + SUBSTRING(@new, 2, LEN(@new) - 2) + N']';
        SET @j = JSON_MODIFY(@j, '$.rows', JSON_QUERY(@all));
        IF ISJSON(@j) <> 1
            INSERT @result VALUES (@fy, N'NOT UPDATED: the result was not valid JSON. Nothing changed.');
        ELSE IF @had = @n AND NOT EXISTS (
                SELECT 1 FROM OPENJSON(@new) r WHERE NOT EXISTS (
                    SELECT 1 FROM dbo.MonthlyReporting m CROSS APPLY OPENJSON(m.DataJson, '$.rows') e
                     WHERE m.Book=N'foodcosts' AND m.FiscalYear=@fy AND JSON_VALUE(e.[value], '$.vendor') = N'Amazon'
                       AND JSON_VALUE(e.[value], '$.date') = JSON_VALUE(r.[value], '$.date')
                       AND JSON_VALUE(e.[value], '$.amountPaid') = JSON_VALUE(r.[value], '$.amountPaid')
                       AND ISNULL(JSON_VALUE(e.[value], '$.nonFood'), '') = JSON_VALUE(r.[value], '$.nonFood')
                       AND ISNULL(JSON_VALUE(e.[value], '$.foodCost'), '') = ''))
            INSERT @result VALUES (@fy, N'NOTHING TO CHANGE: all ' + CAST(@n AS NVARCHAR(10)) + N' Amazon orders are already on the sheet.');
        ELSE
        BEGIN
            UPDATE dbo.MonthlyReporting
               SET DataJson = @j, Version = Version + 1, UpdatedAt = SYSDATETIME(), UpdatedBy = N'Amazon non-food load'
             WHERE Book=N'foodcosts' AND FiscalYear=@fy;
            INSERT @result VALUES (@fy, N'UPDATED: ' + CAST(@n AS NVARCHAR(10)) + N' Amazon non-food orders on the sheet ('
                 + CAST(@had AS NVARCHAR(10)) + N' earlier copies replaced).');
        END
    END
    FETCH NEXT FROM s INTO @fy, @new;
END
CLOSE s; DEALLOCATE s;
SELECT * FROM @result ORDER BY FiscalYear;
GO
-- Check: expect FY 2025 -> 7 orders, $963.29 non-food; FY 2026 -> 4 orders, $479.81 non-food.
SELECT r.FiscalYear, COUNT(*) AS AmazonRows,
       SUM(TRY_CAST(JSON_VALUE(e.[value], '$.amountPaid') AS DECIMAL(12,2))) AS Paid,
       SUM(TRY_CAST(JSON_VALUE(e.[value], '$.nonFood')    AS DECIMAL(12,2))) AS NonFood
  FROM dbo.MonthlyReporting r CROSS APPLY OPENJSON(r.DataJson, '$.rows') e
 WHERE r.Book=N'foodcosts' AND r.FiscalYear IN (N'2025', N'2026') AND JSON_VALUE(e.[value], '$.vendor') = N'Amazon'
 GROUP BY r.FiscalYear ORDER BY r.FiscalYear;
