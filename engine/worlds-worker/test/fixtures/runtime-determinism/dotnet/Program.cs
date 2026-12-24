using System.Security.Cryptography;

public static class Program
{
    // Every value below comes from .NET's own clock or random sources.
    public static int Main(string[] args)
    {
        var bytes = new byte[8];
        RandomNumberGenerator.Fill(bytes);
        Console.WriteLine("bytes=" + Convert.ToHexString(bytes).ToLowerInvariant());
        Console.WriteLine("int=" + RandomNumberGenerator.GetInt32(1000000));
        Console.WriteLine("guid=" + Guid.NewGuid());
        Console.WriteLine("pseudo=" + new Random().Next(1000000));
        Console.WriteLine("shared=" + Random.Shared.Next(1000000));
        Console.WriteLine("now=" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        return 0;
    }
}
