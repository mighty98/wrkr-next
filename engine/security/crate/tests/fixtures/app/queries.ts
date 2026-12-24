import express from 'express';
import xpath from 'xpath';
import { DOMParser } from '@xmldom/xmldom';

const doc = new DOMParser().parseFromString('<catalog/>', 'text/xml');
function escapeLdapFilter(v: string) { return v.replace(/[*()\\\0]/g, (c) => '\\' + c.charCodeAt(0).toString(16)); }
function escapeXPathString(v: string) { return `concat('${v.split("'").join(`', "'", '`)}')`; }

const app = express();
app.get('/staff', (req, res) => {
  const term = String(req.query.term);
  const filter = `(mail=${term})`;
  const either = `(|(cn=*${term}*)(uid=${term}))`;
  const safe = `(mail=${escapeLdapFilter(term)})`;
  const notAFilter = `(${term} results)`;
  res.json({ filter, either, safe, notAFilter });
});
app.get('/catalog', (req, res) => {
  const code = String(req.query.code);
  const nodes = xpath.select(`/catalog/course[@code='${code}' and @status='published']`, doc);
  const found = xpath.select(`//document[contains(name, '${code}')]`, doc);
  const safe = xpath.select(`/catalog/course[@code=${escapeXPathString(code)}]`, doc);
  const url = `/catalog/${code}`;
  res.json({ nodes, found, safe, url });
});
