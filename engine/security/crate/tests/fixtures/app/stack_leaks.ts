import { NextResponse } from "next/server";
import type { Response } from "express";

export function growth(res: Response, presentation: string, run: () => unknown) {
  try {
    res.json(run());
  } catch (err) {
    const error = err as Error;
    if (presentation === "worked") {
      res.status(500).json({ error: error.message, stack: error.stack });
    } else {
      res.status(500).json({ error: "Unable to compute the projection" });
    }
  }
}

export function diagnostics(error: unknown, detailLevel: string) {
  if (detailLevel === "full") {
    const stack = error instanceof Error ? error.stack : undefined;
    return NextResponse.json({ error: "failed", stack }, { status: 500 });
  }
  console.error({ stack: (error as Error).stack });
  return NextResponse.json({ error: "failed" }, { status: 500 });
}
