# egg-cute-tcp

A TCP server plugin for [Egg.js](https://eggjs.org). It accepts raw TCP connections from devices, runs incoming and outgoing data through a chain of handlers you write, and keeps track of device sessions across workers and machines using Redis plus a Pub/Sub channel (Redis or RabbitMQ).

English | [简体中文](./README.zh-CN.md)

## Features

- One or several TCP servers per app, each with its own port, protocol, parser and handler chains.
- Pluggable **in chain** (device → server) and **out chain** (server → device) handlers.
- Session management: one session per connection, registered by a device key (for example an IMEI).
- Cluster aware: `sessionHub.send()` reaches a device even when it is connected to another worker or machine, and a device that reconnects elsewhere has its stale session kicked automatically.
- Hand the result of a handler to downstream systems with `sessionHub.publish()` (Redis or RabbitMQ).
- Idle timeout, TCP keep-alive, optional per-connection ordered dispatch.
- Pub/Sub backend is switchable: Redis or RabbitMQ.
- TypeScript typings included.

## Requirements

- Node.js >= 18
- The following Egg plugins must be enabled:
  - [`egg-redis`](https://github.com/eggjs/egg-redis) (session cache, and Pub/Sub when `pubSubType` is `redis`)
  - A snowflake plugin named `egg-cute-snowflake` that provides `app.snowflake.nextId()` (used to generate session ids; it must return a `number`)
  - `egg-rabbitmq` (exposes `app.rabbit`), only when `pubSubType` is `rabbit`

## Install

```bash
npm i egg-cute-tcp --save
```

## Enable the plugin

```js
// config/plugin.js
exports.tcp = {
  enable: true,
  package: 'egg-cute-tcp',
};
```

## Quick start

### 1. Configure a single TCP server

```js
// config/config.default.js
exports.tcp = {
  app: true,
  pubSubType: 'redis',
  pubSubChannel: 'cute-tcp:pub_sub',
  eventSend: 'client.send',
  eventKickout: 'client.kickout',
  client: {
    port: 1883,
    protocol: 'ect',
    enableDispatchQueue: false,
    idleTimeout: 300,
    keepAlive: 60 * 1000,
    sessionKeyCacheKey: 'tcp:{ect}:session:key',
    sessionIdCacheKey: 'tcp:{ect}:session:id',
    publishChannel: '', // set a channel name to enable sessionHub.publish(), see "Publishing to downstream systems"
    chainPath: 'app/tcp/chain',
    parserPath: 'app/tcp/parser',
    inChain: ['auth', 'dispatcher'],
    outChain: ['encrypt'],
  },
};
```

The plugin ships **no** default `client` / `clients`, so write the options you need, see [Configuration](#configuration).

### 2. Write handlers

Handlers live in the directory set by `chainPath` (relative to the app's base directory).

```js
// app/tcp/chain/auth.js
const { Chain } = require('egg-cute-tcp');

class Auth extends Chain {
  async handle(session, message, sessionHub) {
    if (!session.sessionKey) {
      // parse the device key (for example the IMEI) from the login packet
      session.sessionKey = '...';
      await sessionHub.register(session);
    }
    return { message };
  }
}

module.exports = Auth;
```

```js
// app/tcp/chain/dispatcher.js
const { Chain } = require('egg-cute-tcp');

class Dispatcher extends Chain {
  async handle(session, message, sessionHub) {
    this.ctx.logger.info('sessionId: %s, message: %s', session.sessionId, message);
    // business logic ...
    // return { break: true } to stop the remaining in-chain handlers
  }
}

module.exports = Dispatcher;
```

```js
// app/tcp/chain/encrypt.js (out chain)
const { Chain } = require('egg-cute-tcp');

class Encrypt extends Chain {
  async handle(session, message, sessionHub) {
    // `message` is whatever was passed to sessionHub.send().
    // The last out-chain handler must return a Buffer or a string.
    return { message: Buffer.from(JSON.stringify(message)) };
  }
}

module.exports = Encrypt;
```

### 3. Send a message to a device

```js
// anywhere in your app, after the app is ready
const ok = await app.tcp.sessionHub.send(imei, { cmd: 'reboot' });
```

### 4. Hand the processed data to downstream systems (optional)

Set `publishChannel` on the client and call `sessionHub.publish()` from a handler, see [Publishing to downstream systems](#publishing-to-downstream-systems).

## Multiple TCP servers

Use `clients` instead of `client`.

```js
exports.tcp = {
  app: true,
  pubSubType: 'redis',
  pubSubClient: '',
  pubSubChannel: 'cute-tcp:pub_sub',
  eventSend: 'client.send',
  eventKickout: 'client.kickout',
  clients: {
    bsj: {
      port: 1882,
      enableDispatchQueue: false,
      idleTimeout: 300,
      keepAlive: 60 * 1000,
      sessionRedisClient: '',
      sessionKeyCacheKey: 'tcp:{bsj}:session:key',
      sessionIdCacheKey: 'tcp:{bsj}:session:id',
      publishChannel: 'cute-tcp:uplink', // clients may share one channel, downstream tells them apart by the payload's protocol field
      parserPath: '',
      chainPath: '',
      inChain: [],
      outChain: [],
    },
    swd: {
      port: 1881,
      enableDispatchQueue: false,
      idleTimeout: 300,
      keepAlive: 60 * 1000,
      sessionRedisClient: '',
      sessionKeyCacheKey: 'tcp:{swd}:session:key',
      sessionIdCacheKey: 'tcp:{swd}:session:id',
      publishChannel: 'cute-tcp:uplink',
      parserPath: '',
      chainPath: '',
      inChain: [],
      outChain: [],
    },
  },
};
```

```js
const bsj = app.tcp.get('bsj');
await bsj.sessionHub.send(imei, message);
bsj.parser.cute.decode(hex);

const swd = app.tcp.get('swd');
await swd.sessionHub.send(imei, message);
```

`client` and `clients` are mutually exclusive: use one or the other. With `clients`, each client's `protocol` is always its key; any configured value is overridden.

## Configuration

### Global options

| Option | Default | Description |
| --- | --- | --- |
| `app` | `true` | Set to `false` to disable the plugin (no server, no Pub/Sub) without removing it. |
| `pubSubType` | `'redis'` | Pub/Sub backend: `'redis'` or `'rabbit'`. The matching plugin must be enabled. |
| `pubSubChannel` | `'cute-tcp:pub_sub'` | Redis channel name, or the name of the RabbitMQ fanout exchange. Used for control messages between workers. |
| `pubSubClient` | `''` | Name of a client in a multi-instance `egg-redis` / `egg-rabbitmq` setup, i.e. `app.redis.get('r1')` → `'r1'`. Leave empty when you use a single instance. |
| `eventSend` | `'client.send'` | `type` of the Pub/Sub message that sends data to a device. |
| `eventKickout` | `'client.kickout'` | `type` of the Pub/Sub message that kicks a device offline. |
| `client` | – | A single TCP server. |
| `clients` | – | Several TCP servers, keyed by name. |

### Per-client options

The plugin does not ship defaults for `client` / `clients`: write them in your own config. `port`, `idleTimeout`, `sessionKeyCacheKey` and `sessionIdCacheKey` are required, and `inChain` / `outChain` must be arrays (use `[]` when empty). The "Example" column holds the values used in the examples above.

| Option | Example | Description |
| --- | --- | --- |
| `port` | `1883` | TCP port to listen on. Required. |
| `protocol` | `'ect'` | Device protocol identifier. Pub/Sub messages carry it, so devices of different protocols never interfere with each other. With a single `client` it falls back to `'ect'`; with `clients` it is always the client's key. |
| `enableDispatchQueue` | `false` | Process the data **received from** one connection strictly one after another. Guarantees ordering, but a burst of data from one device queues up in memory. It does not order `send()` calls, see [Ordering](#sessionhubsendsessionkey-message). |
| `idleTimeout` | `300` | Idle timeout in **seconds**; must be a positive integer. Required. The connection is closed when no data has been received from the device for this long. Data sent by the server does not reset it. |
| `keepAlive` | `60000` | Initial delay of TCP keep-alive probes in **milliseconds**. |
| `sessionRedisClient` | `''` | Name of the `egg-redis` client that stores sessions, i.e. `app.redis.get('r1')` → `'r1'`. Leave empty for the default client. |
| `sessionKeyCacheKey` | `'tcp:{ect}:session:key'` | Redis key prefix for the map `sessionKey → sessionId`. Required, must be unique across clients. |
| `sessionIdCacheKey` | `'tcp:{ect}:session:id'` | Redis key prefix for the map `sessionId → session`. Required, must be unique across clients. |
| `publishChannel` | `''` | Target of [`sessionHub.publish()`](#sessionhubpublishsession-data-options): a Redis channel name, or a RabbitMQ topic exchange name. Empty disables it for this client. Must differ from `pubSubChannel`, otherwise the app refuses to start. Several clients may share one value, consumers tell them apart by the `protocol` field of the payload. |
| `parserPath` | `''` | Directory of parser classes, relative to the app base directory. |
| `chainPath` | `''` | Directory of handler classes, relative to the app base directory. |
| `inChain` | `[]` | Names of the in-chain handlers, executed in array order. |
| `outChain` | `[]` | Names of the out-chain handlers, executed in array order. |
| `tls` | `{ enable: false }` | TLS settings, see [TLS](#tls). |

A handler's name is the name Egg's loader gives its file: `dispatcher.js` → `dispatcher`, `in/auth.js` → `in.auth`.

## TLS

Set `tls.enable` on a client to make its server speak TLS instead of plain TCP. Handlers, sessions and Pub/Sub work exactly the same; handlers receive the decrypted data.

```js
exports.tcp = {
  client: {
    port: 8883,
    idleTimeout: 300,
    sessionKeyCacheKey: 'tcp:{ect}:session:key',
    sessionIdCacheKey: 'tcp:{ect}:session:id',
    inChain: [],
    outChain: [],
    tls: {
      enable: true,
      key: 'config/certs/server.key',   // file path (absolute or relative to the app base dir), PEM string or Buffer
      cert: 'config/certs/server.crt',
    },
  },
};
```

- `key`, `cert`, `ca` and `pfx` may be file paths, PEM strings or `Buffer`s. `key` and `pfx` also accept Node's object form, `[{ pem, passphrase }]` / `[{ buf, passphrase }]`, where `pem` / `buf` may again be a file path, a PEM string or a Buffer. Every other option in `tls` is passed unchanged to Node's [`tls.createServer()`](https://nodejs.org/api/tls.html#tlscreateserveroptions-secureconnectionlistener), so `minVersion`, `ciphers`, `handshakeTimeout`, `requestCert` + `ca` (mutual TLS) and so on all work.
- A port is either plain TCP or TLS, never both. Use two `clients` if you need both.
- Write `tls: { enable: true, key, cert }` for each client that needs it.
- Failed handshakes (plain TCP talking to a TLS port, port scanners, ...) are logged as warnings and dropped.
- The device firmware must support TLS and trust your certificate.
- To read the certificate of a device in a handler with mutual TLS, use `sessionHub.getPeerCertificate(sessionId)`.
- Certificates are read once at startup; restart the workers after renewing them.

To try it locally:

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout server.key -out server.crt -days 365 -subj "/CN=localhost"
openssl s_client -connect 127.0.0.1:8883
```

## Handlers

An in-chain or out-chain handler extends `Chain` and implements:

```js
async handle(session, message, sessionHub)
```

- Handler instances are created once per client and shared by all connections, so keep them stateless. Store per-connection state on `session`.
- Return `undefined`, or an object `{ message, break }`:
  - `message`: replaces the message passed to the next handler.
  - `break: true`: stops the remaining handlers of this chain.
- If a handler **throws**, the error is logged and the chain is aborted:
  - in chain: the current message is dropped (the session's Redis keep-alive is still refreshed);
  - out chain: nothing is written to the socket and `send()` resolves to `false`.
- Whatever the out chain returns last must be a `Buffer` or a `string`.

### Sticky and split packets

The plugin hands you raw chunks exactly as they arrive from the socket. Framing is up to you; the recommended place is the first handler of the in chain. The channel provides `session.channel.frameBuf` to hold the unfinished frame. Do not `await` anything between reading and updating that buffer, otherwise two chunks received back to back can overwrite each other's state. A framing handler may return an array as `message` (zero or several frames) and let the following handlers iterate over it.

### Parsers

Classes extending `Parser` (`encode` / `decode`) in `parserPath` are instantiated and exposed as `app.tcp.parser.<name>` (or `app.tcp.get('<client>').parser.<name>`). The plugin never calls them itself; use them from your handlers.

## Sessions

Every connection gets a `session` with `sessionId` (generated by `app.snowflake`), `protocol`, `clientIp`, `clientPort`, `connectTime` and an empty `sessionKey`. It becomes addressable by device key only after you register it. `connectTime` and `registerTime` are UTC times formatted as `YYYY-MM-DD HH:mm:ss`.

### `sessionHub.register(session)`

Call it after the device is authenticated and `session.sessionKey` is set. It:

1. maps `sessionKey → session` in this process;
2. writes both Redis records;
3. broadcasts an online event so that every other worker or machine drops its older session for the same key;
4. closes an older local session with the same key.

### `sessionHub.send(sessionKey, message)`

Runs the out chain and writes to the device.

- Device connected to this process: resolves `true` once the data was handed to the socket (`false` if the connection is gone or the out chain failed).
- Device connected elsewhere: the command is published over Pub/Sub and the worker that owns the connection sends it. `true` only means "published"; it does not mean the device received the data. `false` means the device has no online record in Redis, or an error occurred.

**Ordering.** Every `send()` call runs the out chain on its own and writes to the socket when the chain finishes. When the out-chain handlers do asynchronous work (encryption through a remote service, a database lookup, ...), two calls made back to back (`send(A)` then `send(B)`) are **not guaranteed** to reach the device in that order. If your protocol needs strict ordering:

- `await` the first `send()` before calling the next one, or
- put the commands into a single message.

Messages published over Pub/Sub by different processes have no defined order either.

### Other methods

- `sessionHub.getSession(sessionKey)`: the local session, or `null`.
- `sessionHub.getKeys()`: device keys connected to this process.
- `sessionHub.getPeerCertificate(sessionId)`: the certificate of a device connected over TLS with mutual TLS enabled, or `null` if the session is gone or the connection is not TLS. An empty object means the device presented no certificate.
- `sessionHub.kickout(sessionKey)`: disconnects a device. Resolves `true` if the connection was closed in this process, or if the command was published to the workers (it does not mean the device is already offline); `false` if the device has no online record or an error occurred.

## Publishing to downstream systems

Besides answering the device, a handler often has to hand the processed data to other systems (a statistics service, a rules engine, a database writer, ...). `sessionHub.publish()` does that through the same backend as Pub/Sub (Redis or RabbitMQ), so you do not have to talk to Redis / RabbitMQ yourself and switching `pubSubType` switches this too.

### Configuration

Set `publishChannel` on every client that should push data downstream (inside `client`, or inside each entry of `clients`):

```js
exports.tcp = {
  pubSubType: 'redis',               // or 'rabbit'
  pubSubChannel: 'cute-tcp:pub_sub', // control messages between workers
  client: {
    // ...
    publishChannel: 'cute-tcp:uplink', // data for downstream systems
  },
};
```

- It is a Redis channel name, or the name of a RabbitMQ **topic** exchange.
- It is configured per client. Several clients may share one value (consumers tell them apart by the `protocol` field of the payload) or use different ones.
- It must differ from `pubSubChannel`, for every client; the app refuses to start otherwise.
- Empty (the default) disables the feature for that client: `publish()` rejects with an error.
- The workers of this plugin never subscribe to it. Your downstream services do.

### `sessionHub.publish(session, data, options)`

```js
await sessionHub.publish(session, data, { routingKey: 'ect.location' });
```

| Parameter | Description |
| --- | --- |
| `session` | The session the data came from. |
| `data` | Anything JSON-serializable. A `Buffer` becomes `{ "type": "Buffer", "data": [...] }`, so convert it to a hex string or an object first. |
| `options.routingKey` | RabbitMQ only, ignored by Redis. The library never fills it in for you, you decide what it is. Defaults to an empty string. |

The downstream service receives this JSON:

```json
{
  "protocol": "ect",
  "sessionKey": "<device key>",
  "sessionId": 123456789,
  "time": 1700000000000,
  "data": { }
}
```

`time` is the publish time in milliseconds since the epoch.

### Recommended: a dedicated publisher handler

Put the publishing in its own handler at the end of the in chain. The previous handler returns the result as `message`:

```js
// app/tcp/chain/dispatcher.js
const { Chain } = require('egg-cute-tcp');

class Dispatcher extends Chain {
  async handle(session, message, sessionHub) {
    const result = await this.ctx.service.device.handle(session, message);
    if (!result) return { break: true }; // nothing to publish
    return { message: result };          // passed on to the next handler
  }
}

module.exports = Dispatcher;
```

```js
// app/tcp/chain/publisher.js
const { Chain } = require('egg-cute-tcp');

class Publisher extends Chain {
  async handle(session, message, sessionHub) {
    await sessionHub.publish(session, message, { routingKey: `${session.protocol}.uplink` });
  }
}

module.exports = Publisher;
```

```js
inChain: ['auth', 'dispatcher', 'publisher'],
```

### What the backends do

| | Redis | RabbitMQ |
| --- | --- | --- |
| Target | `PUBLISH` to the channel `publishChannel` | A **topic** exchange named `publishChannel` |
| `routingKey` | Ignored | Used for routing |
| Declaration | – | The exchange is declared (durable) on the first publish and again after `restart()`. If an exchange with that name already exists with different arguments, the broker rejects it |
| Durability | None: fire-and-forget, nothing is stored | Messages are published as persistent |
| No consumer | The message is lost | Without a bound queue the broker drops the message |

Consuming side:

- **Redis**: `SUBSCRIBE` to `publishChannel`. A service that is not subscribed at that moment misses the message. If you cannot afford that, publish to a Redis Stream or a queue from your own handler instead.
- **RabbitMQ**: declare a durable queue and bind it to the exchange with a binding key, for example `ect.*` or `ect.location`, or `#` for everything. A message with an empty `routingKey` is only matched by a `#` binding, so either always pass a `routingKey` or bind with `#`. For no message loss, the exchange (durable), the message (persistent) and the queue (durable) must all be durable.

### Things to keep in mind

- **Errors.** `publish()` rejects when `publishChannel` is not configured or the backend fails. In the in chain this is logged and aborts the chain; if it is the last handler, nothing else is lost.
- **Latency.** Awaiting `publish()` delays the rest of the chain and the session's Redis keep-alive, and with `enableDispatchQueue` it also delays the next message of that device. If you do not want to wait, call it without `await` and add your own `.catch()` for logging.
- **Ordering.** With `enableDispatchQueue: false`, several messages from one device are processed concurrently and may be published in a different order than they arrived. Turn the dispatch queue on if downstream systems need the original order.

## Clustering

### Pub/Sub messages

Every worker subscribes to `pubSubChannel`: a Redis channel, or a RabbitMQ non-durable fanout exchange with one exclusive temporary queue per worker. Programs that do not use this library can control devices by publishing JSON text to it:

```json
{ "type": "client.send", "protocol": "ect", "sessionKey": "<device key>", "message": { } }
```

```json
{ "type": "client.kickout", "protocol": "ect", "sessionKey": "<device key>" }
```

`type` must equal `eventSend` / `eventKickout`. `message` goes through JSON, so it must be JSON-serializable.

When a device registers on a new worker, an internal `client.connected` message makes the other workers close their older session of that device. Only sessions older than the new one are kicked, so a device that reconnects quickly cannot kick itself offline.

### Redis data

| Key | Value |
| --- | --- |
| `<sessionKeyCacheKey>:<sessionKey>` | the `sessionId` |
| `<sessionIdCacheKey>:<sessionId>` | the session as JSON |

The TTL is 1.5 × `idleTimeout`. It is refreshed when the device sends data, at most once every 0.5 × `idleTimeout`, so Redis never forgets a device whose connection is still alive.

### Redis Cluster

Both keys are used together in Lua scripts, so they must hash to the same slot. Put the protocol in a hash tag:

```js
sessionKeyCacheKey: 'tcp:{swd}:session:key',
sessionIdCacheKey: 'tcp:{swd}:session:id',
```

### RabbitMQ reconnects

Only needed when `pubSubType` is `rabbit` (the Redis client resubscribes by itself). After `egg-rabbitmq` re-establishes its connection, call:

```js
// inside the reconnect callback of your rabbit plugin (an async function)
await app.tcpPubSub?.restart?.();
```

Messages broadcast while the connection was down are lost.

## Lifecycle

- The TCP servers and the Pub/Sub subscription start in `app.ready`. If the port cannot be bound or the subscription fails, the worker logs the error and exits with code 1.
- On shutdown the servers stop accepting connections and all sessions are closed.
- The plugin runs in app workers only (not in the agent).

## TypeScript

```ts
import { Chain, TcpSession, TcpSessionHub } from 'egg-cute-tcp';

export default class Publisher extends Chain {
  async handle(session: TcpSession, message, sessionHub: TcpSessionHub) {
    await sessionHub.publish(session, message, { routingKey: `${session.protocol}.uplink` });
  }
}
```

## Questions & Suggestions

Please open an issue [here](https://github.com/wadezha/egg-cute-tcp/issues).

## License

[MIT](LICENSE)