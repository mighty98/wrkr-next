using Storefront.Payments;

var builder = WebApplication.CreateBuilder(args);
builder.Logging.ClearProviders();
builder.Services.AddSingleton<IPaymentGateway, CardGateway>();
var app = builder.Build();

app.MapPost("/orders/{order}/pay", async (string order, IPaymentGateway gateway) =>
{
    var receipt = await gateway.ChargeAsync(new ChargeRequest(order, 1250, "EUR"));
    return Results.Ok(new { order, receipt = receipt.Id, status = receipt.Status, fee = Fees.For(receipt) });
});

if (args.Length > 0 && args[0] == "--once")
{
    // Run once: serve one request on loopback and print the answer, so the app also runs as a plain process.
    app.Urls.Add("http://127.0.0.1:5080");
    await app.StartAsync();
    using var client = new HttpClient();
    using var response = await client.PostAsync("http://127.0.0.1:5080/orders/order-7/pay", null);
    Console.WriteLine($"status={(int)response.StatusCode}");
    Console.WriteLine($"body={await response.Content.ReadAsStringAsync()}");
    await app.StopAsync();
    return;
}

app.Run();
