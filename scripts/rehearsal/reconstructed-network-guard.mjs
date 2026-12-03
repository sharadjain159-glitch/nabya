// Rehearsal-only preload. Does not alter archived source or published settings.
// OS network namespaces are unavailable here; this Node boundary supplements
// absent real credentials, TEST mode, disabled workers and private PG sockets.
import net from "node:net";
import dgram from "node:dgram";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const socketRoot = process.env.NABYA_RECONSTRUCTED_SOCKET_ROOT;
if (!socketRoot?.startsWith("/tmp/nabya-reconstructed-")) {
  throw new Error("Explicit isolated socket root required");
}
function deny() {
  throw new Error("REHEARSAL_OUTBOUND_OR_CHILD_PROCESS_BLOCKED");
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof options === "object" && options?.path) {
    if (!options.path.startsWith(`${socketRoot}/`)) deny();
  } else if (typeof options === "string" && !/^\d+$/.test(options)) {
    if (!options.startsWith(`${socketRoot}/`)) deny();
  } else {
    const host = typeof options === "object" ? options.host : args[1];
    const port = Number(typeof options === "object" ? options.port : options);
    if (!["127.0.0.1", "::1", "localhost"].includes(host) ||
        ![46120, 46121].includes(port)) deny();
  }
  return connect.apply(this, args);
};
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (typeof args[0] === "number") {
    if (![46120, 46121].includes(args[0])) deny();
    if (typeof args[1] === "string") args[1] = "127.0.0.1";
    else args.splice(1, 0, "127.0.0.1");
  } else if (typeof args[0] === "object" && args[0]?.port) {
    if (![46120, 46121].includes(Number(args[0].port))) deny();
    args[0] = { ...args[0], host: "127.0.0.1" };
  } else deny();
  return listen.apply(this, args);
};
dgram.createSocket = deny;
for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  child[key] = deny;
}
const fetch = globalThis.fetch;
globalThis.fetch = function (input, ...args) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      !["46120", "46121"].includes(url.port)) deny();
  return fetch(input, ...args);
};
syncBuiltinESMExports();
