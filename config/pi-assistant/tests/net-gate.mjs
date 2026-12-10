// The tests' network gate (README.md, "Tests"): loaded in the test process by setup.mjs and, through `--import` in
// NODE_OPTIONS, in every Node process it starts, it lets them reach only loopback addresses and Unix sockets. A refusal
// fails the call with ERR_MILO_TEST_NET_DENIED and is written to MILO_TEST_GATE_LOG, which fails the test.
import dgram from "node:dgram";
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import net from "node:net";

const CODE = "ERR_MILO_TEST_NET_DENIED";

if (!globalThis[Symbol.for("milo.net-gate")]) {

  const loopback = (host) => {
    if (host === undefined || host === null || host === "") return true;
    const name = String(host).replace(/^\[|\]$/g, "").toLowerCase();
    if (name === "localhost") return true;
    if (net.isIPv4(name)) return name.startsWith("127.") || name === "0.0.0.0";
    if (net.isIPv6(name)) return name === "::1" || name === "::" || /^::ffff:127\./.test(name) || /^(0:){7}1$/.test(name);
    return false;
  };

  const refuse = (what, target) => {
    const line = `${process.pid} net ${what} ${target} (${process.argv.slice(1, 3).join(" ")})`;
    if (process.env.MILO_TEST_GATE_LOG) try { appendFileSync(process.env.MILO_TEST_GATE_LOG, `${line}\n`); } catch {}
    return Object.assign(new Error(`Milo tests: no network but loopback: ${what} ${target}`), { code: CODE });
  };
  const callbackOf = (args) => args.findLast((arg) => typeof arg === "function");

  // TCP of net, tls, http(s), http2, fetch and WebSocket all goes through a socket's connect.
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const [first] = args;
    const options = Array.isArray(first) ? first[0] : first;
    let host, port;
    if (options && typeof options === "object") {
      if (options.path !== undefined) return connect.apply(this, args);
      [host, port] = [options.host, options.port];
    } else if (typeof first === "string" && !/^\d+$/.test(first)) return connect.apply(this, args);
    else [port, host] = [first, typeof args[1] === "string" ? args[1] : undefined];
    if (loopback(host)) return connect.apply(this, args);
    const error = refuse("connect", `${host}:${port}`);
    process.nextTick(() => this.destroy(error));
    return this;
  };

  // Name lookups: only loopback names, as any other would ask a resolver on the network.
  const lookups = (key) => /^(lookup|lookupService|resolve\w*|reverse)$/.test(key);
  for (const target of [dns, dns.Resolver.prototype]) {
    for (const key of new Set([...Object.keys(target), ...Object.getOwnPropertyNames(target)])) {
      if (!lookups(key) || typeof target[key] !== "function") continue;
      const real = target[key];
      target[key] = function (name, ...rest) {
        if (key === "lookup" && loopback(name)) return real.call(this, name, ...rest);
        const error = refuse(key, String(name));
        const callback = callbackOf(rest);
        if (callback) return void process.nextTick(() => callback(error));
        throw error;
      };
    }
  }
  for (const target of [dns.promises, dns.promises.Resolver.prototype]) {
    for (const key of new Set([...Object.keys(target), ...Object.getOwnPropertyNames(target)])) {
      if (!lookups(key) || typeof target[key] !== "function") continue;
      const real = target[key];
      target[key] = function (name, ...rest) {
        if (key === "lookup" && loopback(name)) return real.call(this, name, ...rest);
        return Promise.reject(refuse(key, String(name)));
      };
    }
  }

  const send = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function (...args) {
    const address = args.find((arg, index) => index > 0 && typeof arg === "string");
    if (address === undefined || loopback(address)) return send.apply(this, args);
    const error = refuse("udp", address);
    const callback = callbackOf(args);
    if (callback) return void process.nextTick(() => callback(error));
    throw error;
  };
  const udpConnect = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function (port, address, ...rest) {
    if (typeof address !== "string" || loopback(address)) return udpConnect.call(this, port, address, ...rest);
    const error = refuse("udp", `${address}:${port}`);
    const callback = callbackOf(rest);
    if (callback) return void process.nextTick(() => callback(error));
    throw error;
  };
  // Set last, as the guard test checks it before it tries anything.
  globalThis[Symbol.for("milo.net-gate")] = true;
}
