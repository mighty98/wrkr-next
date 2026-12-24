using System.Security.Cryptography;

public static class Program
{
    // The program can draw from RandomNumberGenerator, but this run never does.
    public static int Main(string[] args)
    {
        if (args.Length > 0) Console.WriteLine("bytes=" + RandomNumberGenerator.GetInt32(1000000));
        Console.WriteLine("guid=" + Guid.NewGuid());
        Console.WriteLine("now=" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        return 0;
    }
}
