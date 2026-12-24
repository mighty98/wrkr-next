/*
 * Worlds process control guest loader for .NET (a startup hook, run
 * through DOTNET_STARTUP_HOOKS before the program's Main).
 *
 * .NET loads OpenSSL only when the program first uses it, so a program whose
 * RandomNumberGenerator read the run never reaches would never load the
 * OpenSSL RAND provider guest, and its random cut would not be installed.
 * This hook loads OpenSSL at startup by hashing nothing, which reads no
 * randomness: OpenSSL then reads OPENSSL_CONF and loads the provider, which
 * records itself. The hook has no other effect.
 */
internal static class StartupHook
{
    public static void Initialize()
    {
        using (var hash = System.Security.Cryptography.SHA256.Create()) hash.ComputeHash(new byte[0]);
    }
}
