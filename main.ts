// pumpfun-6h-free-paper-replay: selective early-momentum paper bot.
// The strategy lives in strategy.ts; this entrypoint only hands it to the
// harness shim, which owns the wire: one hello message, then one batch per
// slot, one reply of orders per batch.

import { runBot } from "./vendor/makefun-bot.ts";
import { createBot } from "./strategy.ts";

await runBot(createBot());
