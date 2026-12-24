var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();

app.MapGet("/", () => "Hello");
var todos = app.MapGroup("/todos").RequireAuthorization();
todos.MapGet("/", GetAll);
todos.MapPost("/", (Todo todo) => Results.Created($"/todos/{todo.Id}", todo));
todos.MapDelete("/{id:int}", (int id) => Results.NoContent());
app.MapReportEndpoints();

app.Run();

static IResult GetAll() => Results.Ok();
