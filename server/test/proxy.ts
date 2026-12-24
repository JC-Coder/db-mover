import net, { AddressInfo } from "net";

export interface IProxy {
  port: number;
  connections: () => number;
  close: () => void;
}

/** Forwards to a local server, then goes down for good once it has passed on `cutAfterBytes`. */
export const startProxy = async (upstreamPort: number, cutAfterBytes: number): Promise<IProxy> => {
  const sockets = new Set<net.Socket>();
  let connections = 0;
  let received = 0;
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
  };
  const server = net.createServer((client) => {
    connections += 1;
    if (received >= cutAfterBytes) return client.destroy();
    const upstream = net.connect(upstreamPort, "127.0.0.1");
    [client, upstream].forEach(track);
    client.pipe(upstream);
    upstream.on("data", (chunk) => {
      received += chunk.length;
      client.write(chunk);
      if (received >= cutAfterBytes) sockets.forEach((socket) => socket.destroy());
    });
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    close: () => {
      sockets.forEach((socket) => socket.destroy());
      server.close();
    },
  };
};
