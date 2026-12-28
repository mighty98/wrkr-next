// This app has no page at /, and none at an address that a file is named after.
const { readFileSync } = require('node:fs'), { join } = require('node:path');
module.exports = ({ pathname }) => (pathname === '/desk' ? { type: 'text/html', body: readFileSync(join(process.cwd(), 'pages', 'counter.tpl'), 'utf8') } : null);
