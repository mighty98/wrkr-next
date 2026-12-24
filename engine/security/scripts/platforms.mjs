// The prebuilt engine binaries of @thewrkr/security: one npm package per platform,
// installed through optionalDependencies (npm picks the one whose os/cpu match).
// Used by the release workflow, the staging script and the tests.

export const PLATFORMS = [
  { pkg: '@thewrkr/security-linux-x64', dir: 'security-linux-x64', os: 'linux', cpu: 'x64', rust: 'x86_64-unknown-linux-musl', exe: 'wrkr-security' },
  { pkg: '@thewrkr/security-linux-arm64', dir: 'security-linux-arm64', os: 'linux', cpu: 'arm64', rust: 'aarch64-unknown-linux-musl', exe: 'wrkr-security' },
  { pkg: '@thewrkr/security-darwin-arm64', dir: 'security-darwin-arm64', os: 'darwin', cpu: 'arm64', rust: 'aarch64-apple-darwin', exe: 'wrkr-security' },
  { pkg: '@thewrkr/security-darwin-x64', dir: 'security-darwin-x64', os: 'darwin', cpu: 'x64', rust: 'x86_64-apple-darwin', exe: 'wrkr-security' },
  { pkg: '@thewrkr/security-win32-x64', dir: 'security-win32-x64', os: 'win32', cpu: 'x64', rust: 'x86_64-pc-windows-msvc', exe: 'wrkr-security.exe' },
];

export const forHost = (platform = process.platform, arch = process.arch) => PLATFORMS.find((p) => p.os === platform && p.cpu === arch) || null;
