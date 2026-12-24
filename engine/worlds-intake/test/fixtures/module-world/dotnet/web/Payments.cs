namespace Storefront.Payments;

public sealed record ChargeRequest(string Order, int Cents, string Currency);

public sealed record Receipt(string Id, string Status, int Cents);

public interface IPaymentGateway
{
    Task<Receipt> ChargeAsync(ChargeRequest request);
}

/// <summary>The real card processor. A world never reaches it when the gateway is cut.</summary>
public sealed class CardGateway : IPaymentGateway
{
    public Task<Receipt> ChargeAsync(ChargeRequest request) => Task.FromResult(new Receipt("real-" + request.Order, "live", request.Cents));
}
