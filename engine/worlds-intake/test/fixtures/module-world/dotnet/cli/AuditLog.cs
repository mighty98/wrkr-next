namespace Acme.Billing;

public sealed class AuditLog
{
    public void Write(string entry) => Console.Error.WriteLine($"audit {entry}");
}
