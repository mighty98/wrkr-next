// Is this file a test? By where it is and what it is called, in the languages people write tests in.
export function isTest(path) {
  return /(^|\/)(tests?|__tests__|spec|specs)\//i.test(path)
    || /(^|\/)test_[^/]+\.py$/.test(path)
    || /_test\.(go|py|rb)$/.test(path)
    || /\.(test|spec)\.[jt]sx?$/.test(path)
    || /_spec\.rb$/.test(path)
    || /Tests?\.(java|kt|cs|fs)$/.test(path)
    || /Spec\.hs$/.test(path)
    || /\.bats$/.test(path)
    || /(^|\/)test-[^/]+\.[rR]$/.test(path);
}

/** Made by a tool, or somebody else's: nothing a person of this project wrote. */
export function isGenerated(path) {
  return /(^|\/)(node_modules|vendor|dist|build|\.next|target|__generated__|generated|obj|\.terraform|zig-cache|\.zig-cache)\//.test(path)
    || /\.(Designer|g|g\.i)\.cs$|\.tfstate(\.backup)?$|(^|\/)packages\.lock\.json$|\.terraform\.lock\.hcl$/.test(path)
    || /\.(min\.js|lock|map|snap)$/.test(path)
    || /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum|Cargo\.lock|poetry\.lock|Gemfile\.lock)$/.test(path);
}
