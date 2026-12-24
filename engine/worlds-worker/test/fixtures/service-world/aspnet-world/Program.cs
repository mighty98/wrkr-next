// An ASP.NET Core storefront in a full service world: an injected payment
// gateway and a static fee helper (the module tier), env, wall clock and
// randomness (the process tier), an outside rates API (the network tier) and
// a visit counter in the cache REDIS_URL names (the storage tier).
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text;
using Storefront.Payments;

var builder = WebApplication.CreateBuilder(args);
builder.Logging.ClearProviders();
builder.Services.AddSingleton<IPaymentGateway, CardGateway>();
var app = builder.Build();
var http = new HttpClient();

app.MapPost("/orders/{order}/pay", async (string order, IPaymentGateway gateway) =>
{
    var receipt = await gateway.ChargeAsync(new ChargeRequest(order, 1250, "EUR"));
    var rates = await http.GetFromJsonAsync<Rates>("https://api.rates.example.com/v1/rates");
    return Results.Json(new { charge = receipt.Id, total = receipt.Cents, fee = Fees.For(receipt), greeting = Environment.GetEnvironmentVariable("GREETING"),
        at = DateTime.UtcNow.ToString("o"), id = Guid.NewGuid().ToString(), quote = (int)Math.Round(100 * rates!.rate), visits = await Visits() });
});

app.Run("http://0.0.0.0:8080");

// Increments a counter in the cache REDIS_URL names, in the cache's own protocol.
static async Task<int> Visits()
{
    var cache = new Uri(Environment.GetEnvironmentVariable("REDIS_URL") ?? "redis://localhost:6379");
    using var client = new TcpClient();
    await client.ConnectAsync(cache.Host, cache.Port > 0 ? cache.Port : 6379);
    var stream = client.GetStream();
    await stream.WriteAsync(Encoding.ASCII.GetBytes("*2\r\n$4\r\nINCR\r\n$6\r\nvisits\r\n"));
    var buffer = new byte[64];
    var read = await stream.ReadAsync(buffer);
    return int.TryParse(Encoding.ASCII.GetString(buffer, 0, read).Trim().TrimStart(':'), out var count) ? count : -1;
}

record Rates(string quote, double rate);
