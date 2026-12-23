import { execFileSync } from "node:child_process";
import { createConnection, createServer, isIP } from "node:net";

// The Linux host can reach an internal bridge IP even when Docker does not
// publish its ports. Keep this fixed-destination listener on loopback only.
export async function createLoopbackRelay(host, targetPort = 3000, port = 13080) {
  const sockets = new Set();
  const server = createServer((client) => {
    const upstream = createConnection({ host, port: targetPort });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => { client.destroy(); upstream.destroy(); });
      socket.on("close", () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    address: server.address(),
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}

export function converterAddress(container, network, project) {
  const endpoints = Object.entries(container.NetworkSettings.Networks);
  if (!container.State.Running || container.Config.Labels["com.docker.compose.project"] !== project
    || container.Config.Labels["com.docker.compose.service"] !== "office-preview"
    || endpoints.length !== 1 || endpoints[0][1].NetworkID !== network.Id
    || network.Driver !== "bridge" || network.Internal !== true
    || network.Labels["com.docker.compose.project"] !== project
    || isIP(endpoints[0][1].IPAddress) !== 4) {
    throw new Error("Converter must be running on this job's single internal bridge");
  }
  return endpoints[0][1].IPAddress;
}

export async function connectConverter(compose, project, cwd) {
  const docker = (...args) => execFileSync("docker", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const id = docker(...compose, "ps", "--all", "--quiet", "office-preview").trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Expected exactly one converter container");
  const [container] = JSON.parse(docker("inspect", id));
  const names = Object.keys(container.NetworkSettings.Networks);
  if (names.length !== 1) throw new Error("Expected one converter network");
  const [network] = JSON.parse(docker("network", "inspect", names[0]));
  const host = converterAddress(container, network, project);
  const relay = await createLoopbackRelay(host);
  return { ...relay, evidence: { container: id, network: network.Id, internal: true,
    target: `${host}:3000`, listener: relay.address } };
}
