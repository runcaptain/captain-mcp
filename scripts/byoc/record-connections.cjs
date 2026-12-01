// Preloaded into a server process under test (node --require). Appends the
// target of every outbound socket to the file named by CONNECTION_LOG, one
// "host:port" per line. It sits below fetch, so it also sees a request that
// some future code makes without going through the edition's own guard.
const fs = require("node:fs");
const net = require("node:net");

const file = process.env.CONNECTION_LOG;
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0]; // net.connect() passes its normalized arguments
  let target;
  if (first && typeof first === "object") target = first.path ? `unix:${first.path}` : `${first.host ?? "localhost"}:${first.port}`;
  else target = typeof first === "string" && Number.isNaN(Number(first)) ? `unix:${first}` : `${typeof args[1] === "string" ? args[1] : "localhost"}:${first}`;
  if (file) fs.appendFileSync(file, `${target}\n`);
  return realConnect.apply(this, args);
};
