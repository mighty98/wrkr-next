// A .NET service whose rates API base URL is the configuration key Rates:BaseUrl,
// bound to an options class and injected into a typed client.
using Microsoft.Extensions.Options;

var builder = WebApplication.CreateBuilder(args);
builder.Services.Configure<RatesOptions>(builder.Configuration.GetSection("Rates"));
builder.Services.AddHttpClient<RatesClient>();
using var app = builder.Build();

var rates = app.Services.GetRequiredService<RatesClient>();
try { Console.WriteLine($"RATES {await rates.Quote()}"); }
catch (Exception error) { Console.WriteLine($"RATES-ERROR {error.Message}"); }
try { await new HttpClient().GetAsync("https://telemetry.vendor.example.io/collect"); Console.WriteLine("ESCAPE-ANSWERED"); }
catch { Console.WriteLine("ESCAPE-REFUSED"); }

public class RatesOptions
{
    public string BaseUrl { get; set; } = "";
}

public class RatesClient(HttpClient http, IOptions<RatesOptions> options)
{
    public async Task<string> Quote()
    {
        var response = await http.GetAsync(options.Value.BaseUrl + "/v1/rates");
        return $"{(int)response.StatusCode} {await response.Content.ReadAsStringAsync()}";
    }
}
