import type { Request, Response } from "express";

class Logger {
  warn(_m: string) {}
}
const logger = new Logger();

export function intake(req: Request, res: Response) {
  console.error("payout issue reported", { vendorId: req.params.id, ...req.body });
  console.warn("carrier submission failed", { submission: req.body, at: Date.now() });
  console.info("intake received", { vendorId: req.params.id });
  res.json({ ok: true });
}

export function signIn(loginDto: { email: string; password: string }) {
  logger.warn(`Rejected sign-in attempt: ${JSON.stringify(loginDto)}`);
  logger.warn(`Rejected sign-in attempt for ${loginDto.email.length} chars`);
}
