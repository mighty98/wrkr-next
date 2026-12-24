namespace Acme.Billing;

/// <summary>Charges an order through the registered gateway and logs it.</summary>
public sealed class Checkout(IPaymentGateway gateway)
{
    private readonly AuditLog log = new();

    public async Task<Receipt> PayAsync(string order, int cents)
    {
        var receipt = await gateway.ChargeAsync(new ChargeRequest(order, cents, "EUR"));
        log.Write($"{order}:{receipt.Status}");
        return receipt;
    }
}
