import { verifyStartupPremise, type StartupPremiseReceipt } from '@thewrkr/worlds/startup-premise';

/** The caller authenticates the containing adapter envelope first. This binds
 * its runtime observation; it does not verify hidden configuration values,
 * authorize cross-session reuse, or prove native startup has no effects. */
export function verifyGoStartupPremise(session: unknown, expected: { revision: string; image: string; sessionId: string }): Readonly<StartupPremiseReceipt> | undefined {
  if (!session || typeof session !== 'object' || Array.isArray(session)) throw new Error('Startup premise lacks its runtime session.');
  const value = session as Record<string, unknown>;
  if (value.startupPremise === undefined) return undefined;
  if (value.id !== expected.sessionId || value.revision !== expected.revision || value.image !== expected.image || value.name !== `pw-service-${expected.sessionId}` || typeof value.capsuleDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(value.capsuleDigest)) throw new Error('Startup premise belongs to another runtime session.');
  const receipt = verifyStartupPremise(structuredClone(value.startupPremise), { ...expected, capsuleDigest: value.capsuleDigest });
  if (!receipt.checks.sameConfigurationAfterReady || receipt.nativeEffectsComplete !== false) throw new Error('Startup premise lacks its completed runtime observation.');
  return receipt;
}
