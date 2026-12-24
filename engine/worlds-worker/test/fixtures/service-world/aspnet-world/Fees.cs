namespace Storefront.Payments;

public static class Fees
{
    public static int For(Receipt receipt) => receipt.Cents / 40;
}
