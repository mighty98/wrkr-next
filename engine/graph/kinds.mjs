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
