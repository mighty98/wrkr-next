// A pull request touching one file per language, each change planting one
// real bug. Used by langs.test.js (static pipeline, always) and by the opt-in
// end-to-end run with a real agent (WRKR_E2E_CLAUDE=1).
//
// Each entry: path, the base file, [from, to] (the change that plants the bug),
// the text of the planted line in the new file, and what the bug is.

export const PLANTED = [
  {
    lang: 'c_sharp', path: 'src/Billing/Wallet.cs', what: 'insufficient-funds check inverted',
    base: `namespace Shop.Billing
{
    public class InsufficientFundsException : System.Exception { }

    public class Wallet
    {
        public decimal Balance { get; private set; }

        public Wallet(decimal balance) { Balance = balance; }

        public void Withdraw(decimal amount)
        {
            if (amount <= 0) throw new System.ArgumentOutOfRangeException(nameof(amount));
            if (Balance < amount) throw new InsufficientFundsException();
            Balance -= amount;
        }
    }
}
`,
    change: ['if (Balance < amount) throw', 'if (Balance > amount) throw'],
    line: 'if (Balance > amount) throw',
  },
  {
    lang: 'fsharp', path: 'src/Pricing/Discount.fs', what: 'discount added to the price instead of subtracted',
    base: `module Pricing.Discount

let applyDiscount (price: decimal) (percent: decimal) =
    if percent < 0m || percent > 100m then invalidArg "percent" "must be 0-100"
    price - price * percent / 100m
`,
    change: ['    price - price * percent / 100m', '    price + price * percent / 100m'],
    line: 'price + price * percent / 100m',
  },
  {
    lang: 'hcl', path: 'infra/db.tf', what: 'database port opened to the whole internet',
    base: `resource "aws_security_group" "db" {
  name = "orders-db"

  ingress {
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = ["10.0.0.0/16"]
  }
}
`,
    change: ['cidr_blocks = ["10.0.0.0/16"]', 'cidr_blocks = ["0.0.0.0/0"]'],
    line: 'cidr_blocks = ["0.0.0.0/0"]',
  },
  {
    lang: 'dockerfile', path: 'Dockerfile', what: 'the .env file with secrets is copied into the image',
    base: `FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
USER node
CMD ["node", "src/server.js"]
`,
    change: ['COPY src ./src\n', 'COPY src ./src\nCOPY .env ./.env\n'],
    line: 'COPY .env ./.env',
  },
  {
    lang: 'yaml', path: '.github/workflows/pr-title.yml', what: 'PR title pasted into a shell script (script injection)',
    base: `name: pr-title
on:
  pull_request_target:
    types: [opened, edited]

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - name: Check title
        env:
          TITLE: \${{ github.event.pull_request.title }}
        run: |
          echo "$TITLE" | grep -Eq '^(feat|fix|docs|chore):'
`,
    change: [`      - name: Check title
        env:
          TITLE: \${{ github.event.pull_request.title }}
        run: |
          echo "$TITLE" | grep -Eq '^(feat|fix|docs|chore):'`, `      - name: Check title
        run: |
          echo "\${{ github.event.pull_request.title }}" | grep -Eq '^(feat|fix|docs|chore):'`],
    line: 'echo "${{ github.event.pull_request.title }}"',
  },
  {
    lang: 'yaml', path: 'k8s/api.yaml', what: 'liveness probe checks port 80 but the app listens on 8080',
    base: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
spec:
  replicas: 3
  selector:
    matchLabels:
      app: api
  template:
    metadata:
      labels:
        app: api
    spec:
      containers:
        - name: api
          image: shop/api:2.3.1
          ports:
            - containerPort: 8080
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8080
`,
    change: ['              path: /healthz\n              port: 8080', '              path: /healthz\n              port: 80'],
    line: '              port: 80',
  },
  {
    lang: 'sql', path: 'db/cleanup_sessions.sql', what: 'deletes the sessions that are still valid (> instead of <)',
    base: `-- Remove sessions that have expired.
CREATE OR REPLACE PROCEDURE cleanup_sessions()
LANGUAGE sql
AS $$
  DELETE FROM sessions WHERE expires_at < NOW();
$$;
`,
    change: ['WHERE expires_at < NOW()', 'WHERE expires_at > NOW()'],
    line: 'WHERE expires_at > NOW()',
  },
  {
    lang: 'bash', path: 'scripts/prune-backups.sh', what: 'deletes the backups from the last 7 days instead of the older ones',
    base: `#!/bin/sh
set -eu
# Keep a week of backups; delete anything older.
BACKUP_DIR="\${BACKUP_DIR:-/var/backups/shop}"
find "$BACKUP_DIR" -name '*.dump' -mtime +7 -delete
`,
    change: ['-mtime +7 -delete', '-mtime -7 -delete'],
    line: '-mtime -7 -delete',
  },
  {
    lang: 'vue', path: 'web/src/CheckoutButton.vue', what: 'button is disabled when the form is valid (condition inverted)',
    base: `<template>
  <button class="pay" :disabled="!isValid" @click="pay">Pay {{ total }}</button>
</template>

<script setup>
import { computed } from 'vue'
const props = defineProps({ cart: Object, card: Object })
const emit = defineEmits(['pay'])
const isValid = computed(() => props.cart.items.length > 0 && props.card.complete)
const total = computed(() => props.cart.items.reduce((s, i) => s + i.price * i.qty, 0))
function pay() {
  emit('pay', total.value)
}
</script>
`,
    change: [':disabled="!isValid"', ':disabled="isValid"'],
    line: ':disabled="isValid"',
  },
  {
    lang: 'svelte', path: 'web/src/CartTotal.svelte', what: 'reduce has no start value, so the first item object is added to numbers',
    base: `<script>
  export let items = [];
  $: total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
</script>

<p class="total">Total: {total.toFixed(2)}</p>
`,
    change: ['sum + item.price * item.qty, 0);', 'sum + item.price * item.qty);'],
    line: 'sum + item.price * item.qty);',
  },
  {
    lang: 'html', path: 'web/public/login.html', what: 'login form sends the password in the URL (method get)',
    base: `<!doctype html>
<html lang="en">
  <body>
    <form action="/login" method="post">
      <input name="email" type="email" required>
      <input name="password" type="password" required>
      <button type="submit">Sign in</button>
    </form>
  </body>
</html>
`,
    change: ['<form action="/login" method="post">', '<form action="/login" method="get">'],
    line: '<form action="/login" method="get">',
  },
  {
    lang: 'perl', path: 'tools/stock.pl', what: 'assignment instead of comparison: the check is always false and sets every count to 0',
    base: `#!/usr/bin/perl
use strict;
use warnings;

sub report {
    my (%stock) = @_;
    for my $item (sort keys %stock) {
        if ($stock{$item} == 0) {
            print "$item is out of stock\\n";
        }
    }
}

report(apples => 3, pears => 0);
`,
    change: ['if ($stock{$item} == 0) {', 'if ($stock{$item} = 0) {'],
    line: 'if ($stock{$item} = 0) {',
  },
  {
    lang: 'r', path: 'analysis/summary.R', what: '1:length(x) runs with i = 1, 0 when x is empty',
    base: `squares <- function(x) {
  out <- numeric(length(x))
  for (i in seq_along(x)) {
    out[i] <- x[i]^2
  }
  out
}
`,
    change: ['for (i in seq_along(x)) {', 'for (i in 1:length(x)) {'],
    line: 'for (i in 1:length(x)) {',
  },
  {
    lang: 'objc', path: 'ios/Session.m', what: 'NSString compared with == (pointer identity) instead of isEqualToString:',
    base: `#import "Session.h"

@implementation Session

- (BOOL)isAdmin {
    return [self.role isEqualToString:@"admin"];
}

@end
`,
    change: ['return [self.role isEqualToString:@"admin"];', 'return self.role == @"admin";'],
    line: 'return self.role == @"admin";',
  },
  {
    lang: 'zig', path: 'src/queue.zig', what: 'reads items[items.len], one past the end',
    base: `const std = @import("std");

pub fn last(items: []const u32) ?u32 {
    if (items.len == 0) return null;
    return items[items.len - 1];
}
`,
    change: ['return items[items.len - 1];', 'return items[items.len];'],
    line: 'return items[items.len];',
  },
  {
    lang: 'haskell', path: 'src/Stats.hs', what: 'average divides by length - 1',
    base: `module Stats (average) where

average :: [Double] -> Double
average [] = 0
average xs = sum xs / fromIntegral (length xs)
`,
    change: ['sum xs / fromIntegral (length xs)', 'sum xs / fromIntegral (length xs - 1)'],
    line: 'sum xs / fromIntegral (length xs - 1)',
  },
  {
    lang: 'css', path: 'web/public/site.css', what: 'focus outline removed for every element (keyboard users lose focus)',
    base: `.btn {
  padding: 8px 16px;
}

.btn:focus-visible {
  outline: 2px solid #1a73e8;
}
`,
    change: ['.btn:focus-visible {\n  outline: 2px solid #1a73e8;\n}', '*:focus {\n  outline: none;\n}'],
    line: 'outline: none;',
  },
];

export function fixtureFiles() {
  const base = {};
  const head = {};
  for (const p of PLANTED) {
    if (!p.base.includes(p.change[0])) throw new Error(`fixture ${p.path}: change does not apply`);
    base[p.path] = p.base;
    head[p.path] = p.base.replace(p.change[0], p.change[1]);
    if (!head[p.path].includes(p.line)) throw new Error(`fixture ${p.path}: planted line not found`);
  }
  return { base, head };
}

/** 1-based line of the planted bug in the new file. */
export function plantedLine(p) {
  const head = p.base.replace(p.change[0], p.change[1]);
  return head.split('\n').findIndex((l) => l.includes(p.line)) + 1;
}
