/** rustc_private APIs are deliberately version pinned. Other toolchains need
 * their own compiled and validated collector; no host-toolchain substitution. */
export const rustDefinitionCompilerProfile=Object.freeze({
 version:'1.98.0',commit:'88d9e12ae178fab0fb5cc050a94da85685d449ea',host:'aarch64-unknown-linux-gnu',
 image:'rust@sha256:82150a52ec202c1b14d7817e14516c392bb7f5cfebd88f1ed531cb37ebd39922',
 developmentDigest:'sha256:671b9c9431d2867363448f3daa19f3512b10f95fae69fd92acefe869553757d5',
 developmentUrl:'https://static.rust-lang.org/dist/2026-08-20/rustc-dev-1.98.0-aarch64-unknown-linux-gnu.tar.xz',
 maximumDevelopmentBytes:268435456,
});
