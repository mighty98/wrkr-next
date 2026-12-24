public static class Program
{
    public static int Main(string[] args)
    {
        // Environment.GetEnvironmentVariable("IGNORED") in a comment is not a boundary.
        var name = Environment.GetEnvironmentVariable("PW_NAME") ?? "-";
        var stdin = Console.In.ReadToEnd();
        var content = File.Exists("input.txt") ? File.ReadAllText("input.txt") : "-";
        File.WriteAllText("result.txt", name + ":" + content.Trim());
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var bytes = new byte[8];
        using (var device = File.OpenRead("/dev/urandom")) device.ReadExactly(bytes);
        var noise = Convert.ToHexString(bytes).ToLowerInvariant();
        Console.WriteLine("args=" + string.Join(",", args));
        Console.WriteLine("name=" + name);
        Console.WriteLine("stdin=" + stdin.Trim());
        Console.WriteLine("file=" + content.Trim());
        Console.WriteLine("now=" + now);
        Console.WriteLine("random=" + noise);
        Console.Error.WriteLine("probe done");
        return args.Length > 0 && args[0] == "fail" ? 3 : 0;
    }
}
