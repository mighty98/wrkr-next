// A .NET minimal API: env, wall clock, randomness and an outside API in one route.
using System.Net.Http.Json;

var app = WebApplication.Create(args);
var http = new HttpClient();
app.MapGet("/quote", async () =>
{
    var rates = await http.GetFromJsonAsync<Rates>("https://api.rates.example.com/v1/rates");
    return Results.Json(new { greeting = Environment.GetEnvironmentVariable("GREETING"), at = DateTime.UtcNow.ToString("o"), id = Guid.NewGuid().ToString(), quote = (int)Math.Round(100 * rates!.rate) });
});
app.Run("http://0.0.0.0:8080");

record Rates(string quote, double rate);
