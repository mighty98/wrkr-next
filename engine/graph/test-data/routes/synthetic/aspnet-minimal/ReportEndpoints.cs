public static class ReportEndpoints
{
    public static void MapReportEndpoints(this IEndpointRouteBuilder routes)
    {
        var group = routes.MapGroup("/reports");
        group.MapGet("/{year}", (int year) => Results.Ok(year));
    }
}
