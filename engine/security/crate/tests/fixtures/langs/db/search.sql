CREATE PROCEDURE dbo.SearchProducts @term NVARCHAR(100)
AS
BEGIN
    EXEC('SELECT id, name FROM products WHERE name LIKE ''%' + @term + '%''');
END
GO

CREATE PROCEDURE dbo.SearchProductsSafe @term NVARCHAR(100)
AS
BEGIN
    EXEC sp_executesql N'SELECT id, name FROM products WHERE name LIKE @p', N'@p NVARCHAR(102)', @p = @term;
END
GO
