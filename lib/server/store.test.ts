/** The limits when Redis can't be reached, offline (npm test): a server that takes the call and never answers. */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

test("an unreachable Redis costs one short wait, not one per limit check", async () => {
  const hanging = createServer(() => {}).listen(0);
  const { port } = hanging.address() as { port: number };
  Object.assign(process.env, { UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${port}`, UPSTASH_REDIS_REST_TOKEN: "t" });
  const { allow } = await import("./store");
  const t = Date.now();
  assert.equal(await allow("a", 2, 60), true);
  assert.ok(Date.now() - t < 3500, `the first check took ${Date.now() - t} ms`);
  const next = Date.now();
  assert.deepEqual([await allow("a", 2, 60), await allow("a", 2, 60)], [true, false], "the limit still counts, in memory");
  assert.ok(Date.now() - next < 100);
  hanging.closeAllConnections();
  hanging.close();
});
