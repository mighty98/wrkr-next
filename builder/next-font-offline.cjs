// next/font/google, offline. Next reads NEXT_FONT_GOOGLE_MOCKED_RESPONSES
// (its own test switch) as a module mapping each Google Fonts CSS URL to the
// CSS it would have fetched, and then "fetches" each font file URL in that CSS
// as the URL's own bytes. The build can't reach Google from the sandbox, so
// every family gets @font-face rules whose files are not fonts: the browser
// rejects them and renders text in the fallback font Next declares next to it
// (size-adjusted to the family's metrics). Checks measure text in the fallback
// font; nothing reaches the network.
const css = (url) => {
  const u = new URL(url);
  const out = [];
  for (const fam of u.searchParams.getAll('family')) {
    const [name, axes = ''] = fam.split(':');
    const family = name.replace(/\+/g, ' ');
    const [keys = '', values = ''] = axes.split('@');
    const k = keys.split(',');
    const tuples = values ? values.split(';') : ['400'];
    for (const t of tuples) {
      const v = t.split(',');
      const at = (key, d) => (k.includes(key) ? v[k.indexOf(key)] : d);
      const style = at('ital', '0') === '1' ? 'italic' : 'normal';
      const weight = (at('wght', '400') || '400').replace('..', ' ');
      out.push(`@font-face {\n  font-family: '${family}';\n  font-style: ${style};\n  font-weight: ${weight};\n  font-display: swap;\n  src: url(wrkr-offline-${family.replace(/\W/g, '')}-${weight.replace(' ', '-')}-${style}.woff2) format('woff2');\n}`);
    }
  }
  return out.join('\n');
};
module.exports = new Proxy({}, { get: (_, url) => (typeof url === 'string' && url.startsWith('https://') ? css(url) : undefined) });
