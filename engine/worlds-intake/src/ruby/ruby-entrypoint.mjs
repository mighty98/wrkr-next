// Declarative process metadata only: never evaluates Gemfile, gemspec or Rake DSL.
export function rubyScriptPath(command) {
  const match = /^ruby ((?:[A-Za-z_][A-Za-z0-9_-]*\/)*[A-Za-z_][A-Za-z0-9_-]*\.rb)$/.exec(command ?? '');
  return match?.[1] ?? null;
}
export function rubyProcfileEntry(source) {
  if (typeof source !== 'string') return null;
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (lines.length !== 1 || !lines[0].startsWith('web: ')) return null;
  const command = lines[0].slice(5), script = rubyScriptPath(command);
  return script ? { command, script } : null;
}
export function rubyCapsuleRecipe(capsule) {
  const script = rubyScriptPath(capsule?.start?.command);
  if (!script || !['ruby-root-app','ruby-procfile-script'].includes(capsule.start.kind) || (capsule.start.kind === 'ruby-root-app' && script !== 'app.rb') || capsule.build?.length !== 1 || capsule.build[0].kind !== 'ruby-bundle-install' || capsule.build[0].command !== 'bundle config set path vendor/bundle && bundle install --frozen') throw new Error('Ruby capsule requires one locked, source-declared Ruby script');
  // The official buildpack image includes the compiler for native gems. Fetching
  // a toolchain during every build breaks offline repositories before Bundler
  // can consume their committed dependencies. The complete toolchain is pinned
  // here; Bundler still installs the source's frozen dependency graph.
  return ['FROM ruby:3.3-bookworm@sha256:dba270af6994f64e45ee3dd2b85225a2a0d01f29c04508c7a3c7c8dbf59d2a85','WORKDIR /app','COPY . .',
    'RUN bundle config set path vendor/bundle && bundle install --frozen',`CMD ${JSON.stringify(['ruby',script])}`,''].join('\n');
}
