/** The free plan's monthly commands used up, offline (npm test): Upstash answers every command with an error at once. */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

const WINDOW = 10 ** 10; // one window for the whole test, whatever the clock says: store.test.ts says why

test("when Upstash refuses every command, the site's limits and lists go on in this server's memory", async (context) => {
  let asked = 0;
  const refusing = createServer((_, res) => {
    asked++;
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "ERR max requests limit exceeded. Limit: 500000, Usage: 500000." }));
  }).listen(0);
  context.after(() => {
    refusing.closeAllConnections();
    refusing.close();
  });
  const { port } = refusing.address() as { port: number };
  Object.assign(process.env, { UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${port}`, UPSTASH_REDIS_REST_TOKEN: "t" });
  const { allow, claim, spendDailyBudget, store, take } = await import("./store");
  const t = Date.now();

  assert.deepEqual([await allow("a", 2, WINDOW), await allow("a", 2, WINDOW), await allow("a", 2, WINDOW)], [true, true, false], "a limit still counts");
  assert.deepEqual([await spendDailyBudget(1), await spendDailyBudget(1)], [true, false], "so does the day's budget");
  const place = await take("call", 1, WINDOW);
  assert.ok(place);
  assert.equal(await take("call", 1, WINDOW), null);
  await place.release();
  assert.ok(await take("call", 1, WINDOW), "a place given back is free again");
  assert.ok(await claim("job", 60));
  assert.equal(await claim("job", 60), null, "one holder at a time");
  await store.set("k", "v", 60);
  await store.push("rows", "row", 60);
  assert.deepEqual([await store.get("k"), await store.peek("rows", 5)], ["v", ["row"]]);

  assert.ok(asked > 10, "Upstash was asked: a refusal is an answer, so the next command tries again");
  assert.ok(Date.now() - t < 2000, `it all took ${Date.now() - t} ms`);
});
