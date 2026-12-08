import assert from "node:assert/strict";
import { createServer, createConnection } from "node:net";
import { once } from "node:events";
import test from "node:test";
import { converterAddress, createLoopbackRelay } from "./go-diagnostic-converter.mjs";

test("relay binds only loopback, transfers binary bytes both ways and closes active sockets", async (t) => {
  const upstream = createServer((socket) => socket.pipe(socket));
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  t.after(() => upstream.close());
  const relay = await createLoopbackRelay("127.0.0.1", upstream.address().port, 0);
  assert.equal(relay.address.address, "127.0.0.1");
  const client = createConnection(relay.address.port, "127.0.0.1");
  await once(client, "connect");
  const bytes = Buffer.from([0, 255, 128, 10, 13, 42]);
  client.write(bytes);
  assert.deepEqual((await once(client, "data"))[0], bytes);
  const closed = once(client, "close");
  await relay.close(); await closed;
  const rejected = createConnection(relay.address.port, "127.0.0.1");
  assert.equal((await once(rejected, "error"))[0].code, "ECONNREFUSED");
});

test("unreachable upstream and occupied local port fail without leaving clients hanging", async (t) => {
  const reserved = createServer();reserved.listen(0, "127.0.0.1");await once(reserved, "listening");
  const port = reserved.address().port;
  await assert.rejects(createLoopbackRelay("127.0.0.1", port, port), { code: "EADDRINUSE" });
  await new Promise((resolve) => reserved.close(resolve));
  const relay = await createLoopbackRelay("127.0.0.1", port, 0);
  t.after(() => relay.close());
  const client = createConnection(relay.address.port, "127.0.0.1");
  await once(client, "close");
});

test("converter target must belong to this job and have only an internal bridge", () => {
  const container = { State: { Running: true }, Config: { Labels: { "com.docker.compose.project": "job", "com.docker.compose.service": "office-preview" } }, NetworkSettings: { Networks: { private: { IPAddress: "172.23.0.2", NetworkID: "network" } } } };
  const network = { Id: "network", Internal: true, Driver: "bridge", Labels: { "com.docker.compose.project": "job" } };
  assert.equal(converterAddress(container, network, "job"), "172.23.0.2");
  assert.throws(() => converterAddress(container, network, "other"));
  assert.throws(() => converterAddress(container, { ...network, Internal: false }, "job"));
  assert.throws(() => converterAddress({ ...container, State: { Running: false } }, network, "job"));
  assert.throws(() => converterAddress({ ...container, NetworkSettings: { Networks: { ...container.NetworkSettings.Networks, public: {} } } }, network, "job"));
});
