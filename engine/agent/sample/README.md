# Sample: Shlink web client, served locally (127.0.0.1:4810)

Run on 2026-12-05 from this branch. Twelve routes were mapped signed in, with mocked data and a mocked session (engine/statemap/map.mjs with WRKR_AGENT=1 and --only for 12 routes: 74 renders in 74 s). Then:

    wrkr agent --statemap <out>/states.json

An earlier URL-only run (`wrkr agent http://127.0.0.1:4810/`) saw just the signed-out home: 1 state, 6 controls. Full result: shlink-agent-readiness.json.

```
wrkr agent readiness: http://127.0.0.1:4810  (statemap, 0 s)
score 59/100  grade C  (capped from 70)
  site 14/40  ·  states 56/60 over 12 states, 12 signed in
  cap 59: the page is an empty shell without JavaScript

Site (front door)
  pass     5.7/5.7  robots-ai        robots.txt lets AI agents in
  pass     7.6/7.6  bot-wall         No bot wall or challenge for AI agents
  fail     0.0/7.6  content-no-js    Content is readable without running JavaScript
            26 characters of text in the HTML as served, 77 once rendered (34%)
            as served: "Shlink — The URL shortener"
            no <main> in the HTML as served
  fail     0.0/3.8  llms-txt         llms.txt guides agents to the content
            /llms.txt: HTTP 200 (an HTML page, not llms.txt)
            /llms-full.txt: HTTP 200 (an HTML page: the app fallback, not this file)
  fail     0.0/2.9  sitemap          A sitemap lists the pages
            http://127.0.0.1:4810/sitemap.xml: HTTP 200 (an HTML page: the app fallback, not this file)
  partial  0.7/2.9  structured-data  Structured data (JSON-LD) describes the site
            0 JSON-LD blocks; types: none
            <title> "Shlink — The URL shortener"; meta description no; Open Graph no
  fail     0.0/1.9  markdown         Pages offer a markdown version
            Accept: text/markdown -> 200 text/html
            no <link rel="alternate" type="text/markdown">
  fail     0.0/4.8  mcp              An MCP server is discoverable and its tools are usable
            /.well-known/mcp.json: 200 (an HTML page: the app fallback, not this file)
            /.well-known/mcp: 200 (an HTML page: the app fallback, not this file)
            /.well-known/mcp/server-card.json: 200 (an HTML page: the app fallback, not this file)
  na         -      oauth            Agents can get delegated access (OAuth/OIDC metadata)
  na         -      openapi          The API is described (OpenAPI / API catalog)
  info       -      agent-files      Agent instructions and catalogs (AGENTS.md, agent card)
  info       -      payments         Agent payment protocols (x402, ACP, UCP)
  fail     0.0/2.9  webmcp           The page offers WebMCP tools (navigator.modelContext)
            no WebMCP tool registered or declared in 12 rendered states

States (12 scored of 12; worst first)
  score  named     unique    native    injection structure labels    state
    77   100%      100%       92%      100%       67%        0%      /manage-servers · signed in  [12 controls]
    94   100%      100%       83%      100%       67%        -       / · signed in  [6 controls]
    94   100%      100%       86%      100%       67%        -       /server/:serverId/overview · signed in  [7 controls]
    94   100%      100%       86%      100%       67%        -       /server/:serverId/list-short-urls/:page · signed in  [7 controls]
    94   100%      100%       86%      100%       67%        -       /server/:serverId/create-short-url · signed in  [7 controls]
    94   100%      100%       86%      100%       67%        -       /server/:serverId/short-code/:shortCode/edit · signed in  [7 controls]
    94   100%      100%       86%      100%       67%        -       /server/:serverId/manage-tags · signed in  [7 controls]
    94   100%      100%       86%      100%       67%        -       /server/:serverId/manage-domains · signed in  [7 controls]
    94   100%      100%       86%      100%       67%        -       /server/:serverId/orphan-visits/list · signed in  [7 controls]
    97   100%      100%       91%      100%       67%      100%      /server/create · signed in  [11 controls]
    97   100%      100%       92%      100%       67%      100%      /settings/general · signed in  [12 controls]
    97   100%      100%       92%      100%       67%      100%      /settings/short-urls · signed in  [13 controls]

Operability across states
  100%  named      Every control has an accessible name
  100%  unique     Controls can be told apart by name or context
   87%  native     Controls are real controls (buttons are buttons)  (short in 12/12 states)
  100%  injection  No hidden instructions to AI agents (prompt injection)
   67%  structure  The page has structure an agent can navigate  (short in 12/12 states)
   75%  labels     Form fields have labels (placeholders do not count)  (short in 1/4 states)

Next (ranked by points won back)
  +7.6  content-no-js: Render the page on the server (SSR or prerender) so the HTML carries its content; agents that fetch do not run scripts.
  +4.8  mcp: Advertise your MCP server at /.well-known/mcp.json (server card: name, description, endpoint, transport).
  +3.8  llms-txt: Publish /llms.txt: a "# Name" title, a "> summary" line, and sections of markdown links to the pages agents need.
  +2.9  sitemap: Serve /sitemap.xml (urlset) and name it in robots.txt with a "Sitemap:" line.
  +2.9  webmcp: Register the page's main actions as WebMCP tools (navigator.modelContext.registerTool, or <form toolname tooldescription>) so agents call them instead of clicking.

```
