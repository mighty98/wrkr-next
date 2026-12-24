namespace Acme.Billing;

public static class TaxTable
{
    public static decimal RateFor(string country) => country == "NL" ? 0.21m : 0.2m;
}
