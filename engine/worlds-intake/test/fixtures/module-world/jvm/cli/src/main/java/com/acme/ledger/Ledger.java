package com.acme.ledger;

/** Book-keeping the shop writes to after every payment. */
public final class Ledger {
  private Ledger() {}

  public static String record(String entry) {
    throw new IllegalStateException("REAL LEDGER WRITE " + entry);
  }
}
