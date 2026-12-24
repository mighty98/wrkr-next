namespace Acme.Billing;

public sealed record ChargeRequest(string Order, int Cents, string Currency);

public sealed record Receipt(string Id, string Status);

public interface IPaymentGateway
{
    Task<Receipt> ChargeAsync(ChargeRequest request);
}

/// <summary>The real gateway. A world never reaches it when the gateway is cut.</summary>
public sealed class StripeGateway : IPaymentGateway
{
    public Task<Receipt> ChargeAsync(ChargeRequest request) => Task.FromResult(new Receipt("real-" + request.Order, "live"));
}
