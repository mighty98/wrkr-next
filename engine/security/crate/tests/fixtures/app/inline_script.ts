import type { Request, Response } from "express";

export function widget(req: Request, res: Response) {
  const label = String(req.query.label ?? "");
  res.type("html").send(`<div><script>var promoLabel = "${label}"; render(promoLabel);</script></div>`);
}

export function badge(summary: string) {
  return `<span class="badge" onclick="stage('${summary}')">Copy</span>`;
}

export function safeBadge(summary: string, id: number) {
  const safeSummary = summary.replace(/[<>"'&]/g, "");
  return `<span data-id="${id}" onclick="stage(${id})">${safeSummary}</span><script>var s = "${safeSummary}";</script>`;
}
