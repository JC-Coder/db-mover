import { AsyncLocalStorage } from "async_hooks";
import dns from "dns";
import net from "net";

export const PRIVATE_ADDRESS_MESSAGE =
  "This server does not connect to private or local network addresses.";

const PRIVATE_RANGES: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["168.63.129.16", 32], // Azure's internal platform address
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  ["::", 96],
  ["64:ff9b::", 96], // These three carry an IPv4 address that a gateway may unwrap
  ["2001::", 32],
  ["2002::", 16],
  ["64:ff9b:1::", 48],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
];

export const familyOf = (address: string): net.IPVersion => (net.isIPv6(address) ? "ipv6" : "ipv4");

const privateRanges = new net.BlockList();
for (const [address, prefix] of PRIVATE_RANGES) {
  privateRanges.addSubnet(address, prefix, familyOf(address));
}

export const isPrivateAddress = (address: string): boolean => {
  const [withoutZone] = address.split("%");
  return privateRanges.check(withoutZone, familyOf(withoutZone));
};

const guardLookup = (lookup: net.LookupFunction): net.LookupFunction => (host, options, callback) =>
  lookup(host, options, (error, result, family) => {
    const addresses = Array.isArray(result) ? result.map(({ address }) => address) : [result];
    if (!error && addresses.some(isPrivateAddress)) {
      return callback(new Error(PRIVATE_ADDRESS_MESSAGE), result, family);
    }
    callback(error, result, family);
  });

// Failing the lookup reports the error the way every driver already handles.
const REFUSED: net.TcpSocketConnectOpts = {
  host: "refused.invalid",
  port: 1,
  lookup: (_host, _options, callback) =>
    process.nextTick(callback, new Error(PRIVATE_ADDRESS_MESSAGE), "", 4),
};

const guardOptions = (options: net.SocketConnectOpts): net.SocketConnectOpts => {
  if ("path" in options && options.path) return REFUSED;
  const target = options as net.TcpSocketConnectOpts;
  if (target.host && net.isIP(target.host)) return isPrivateAddress(target.host) ? REFUSED : target;
  return { ...target, lookup: guardLookup(target.lookup ?? (dns.lookup as net.LookupFunction)) };
};

const toOptions = (args: unknown[]): net.SocketConnectOpts => {
  const [first, second] = args;
  if (typeof first === "object" && first !== null) return first as net.SocketConnectOpts;
  if (typeof first === "string" && !/^\d+$/.test(first)) return { path: first };
  return { port: Number(first), host: typeof second === "string" ? second : undefined };
};

const publicOnly = new AsyncLocalStorage<boolean>();
const connect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;

// Every driver opens its connections here, including ones the user never typed: replica set
// members, SRV records, proxies and redirects. Checking the connection string would miss those,
// and a name can resolve to a different address the second time.
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  if (!publicOnly.getStore()) return connect.apply(this, args);
  // net.connect() passes its arguments on as one [options, callback] list.
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const callback = list.find((argument) => typeof argument === "function");
  return connect.call(this, guardOptions(toOptions(list)), callback);
} as typeof net.Socket.prototype.connect;

/** Runs `run`, and everything it starts, without access to private addresses or local sockets. */
export const withPublicNetworkOnly = <T>(run: () => T): T => publicOnly.run(true, run);
