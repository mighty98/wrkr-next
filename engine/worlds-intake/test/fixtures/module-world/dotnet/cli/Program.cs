using Acme.Billing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

var builder = Host.CreateApplicationBuilder(args);
builder.Services.AddSingleton<IPaymentGateway, StripeGateway>();
builder.Services.AddSingleton<Checkout>();
using var host = builder.Build();

var checkout = host.Services.GetRequiredService<Checkout>();
var order = args.Length > 0 ? args[0] : "order-1";
try
{
    var receipt = await checkout.PayAsync(order, 1250);
    Console.WriteLine($"receipt={receipt.Id} status={receipt.Status}");
}
catch (Exception error)
{
    Console.WriteLine($"declined={error.Message}");
}
Console.WriteLine($"tax={TaxTable.RateFor("NL")}");
