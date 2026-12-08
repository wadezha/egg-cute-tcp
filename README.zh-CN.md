# egg-cute-tcp

[Egg.js](https://eggjs.org) 的 TCP 服务端插件。它接收设备发起的原始 TCP 连接，让上行和下行数据依次经过你编写的处理器链（handler chain），并借助 Redis 与发布/订阅通道（Redis 或 RabbitMQ）在多个 worker、多台机器之间管理设备会话。

[English](./README.md) | 简体中文

## 特性

- 一个应用可同时启动一个或多个 TCP 服务，每个服务都有独立的端口、协议、解析器和处理器链。
- 可插拔的**入站链**（设备 → 服务端）和**出站链**（服务端 → 设备）。
- 会话管理：每个连接对应一个会话，通过设备标识（例如 IMEI）注册。
- 集群感知：即使设备连在其他 worker 或其他机器上，`sessionHub.send()` 也能把数据送达；设备在别处重连时，旧会话会被自动踢掉。
- 通过 `sessionHub.publish()` 把处理器的处理结果推送给下游系统（Redis 或 RabbitMQ）。
- 空闲超时、TCP keep-alive、可选的单连接串行处理。
- 发布/订阅后端可切换：Redis 或 RabbitMQ。
- 内置 TypeScript 类型声明。

## 环境要求

- Node.js >= 18
- 必须启用以下 Egg 插件：
  - [`egg-redis`](https://github.com/eggjs/egg-redis)（会话缓存；`pubSubType` 为 `redis` 时也用于发布/订阅）
  - 名为 `egg-cute-snowflake` 的雪花 ID 插件，需提供 `app.snowflake.nextId()`（用于生成 sessionId，返回值必须是 `number`）
  - `egg-rabbitmq`（提供 `app.rabbit`），仅在 `pubSubType` 为 `rabbit` 时需要

## 安装

```bash
npm i egg-cute-tcp --save
```

## 启用插件

```js
// config/plugin.js
exports.tcp = {
  enable: true,
  package: 'egg-cute-tcp',
};
```

## 快速开始

### 1. 配置单个 TCP 服务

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
    publishChannel: '', // 填写频道名即可启用 sessionHub.publish()，见“推送给下游系统”
    chainPath: 'app/tcp/chain',
    parserPath: 'app/tcp/parser',
    inChain: ['auth', 'dispatcher'],
    outChain: ['encrypt'],
  },
};
```

插件**不提供** `client` / `clients` 的默认值，请按需填写，详见[配置](#配置)。

### 2. 编写处理器

处理器放在 `chainPath` 指定的目录下（相对于应用根目录）。

```js
// app/tcp/chain/auth.js
const { Chain } = require('egg-cute-tcp');

class Auth extends Chain {
  async handle(session, message, sessionHub) {
    if (!session.sessionKey) {
      // 从登录包中解析出设备标识（例如 IMEI）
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
    // 业务逻辑 ...
    // 返回 { break: true } 可终止入站链中剩余的处理器
  }
}

module.exports = Dispatcher;
```

```js
// app/tcp/chain/encrypt.js（出站链）
const { Chain } = require('egg-cute-tcp');

class Encrypt extends Chain {
  async handle(session, message, sessionHub) {
    // `message` 就是传给 sessionHub.send() 的内容。
    // 出站链最后一个处理器必须返回 Buffer 或 string。
    return { message: Buffer.from(JSON.stringify(message)) };
  }
}

module.exports = Encrypt;
```

### 3. 向设备下发消息

```js
// 应用启动完成（ready）之后，在任意位置调用
const ok = await app.tcp.sessionHub.send(imei, { cmd: 'reboot' });
```

### 4. 把处理结果推送给下游系统（可选）

在 client 里配置 `publishChannel`，并在处理器里调用 `sessionHub.publish()`，详见[推送给下游系统](#推送给下游系统)。

## 多个 TCP 服务

使用 `clients` 代替 `client`。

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
      publishChannel: 'cute-tcp:uplink', // 多个客户端可以共用同一个频道，下游通过消息里的 protocol 字段区分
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

`client` 与 `clients` 互斥，只能二选一。使用 `clients` 时，每个客户端的 `protocol` 固定为它的 key，配置的值会被覆盖。

## 配置

### 全局配置项

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `app` | `true` | 设为 `false` 可在不移除插件的情况下停用它（不启动服务，也不订阅）。 |
| `pubSubType` | `'redis'` | 发布/订阅后端：`'redis'` 或 `'rabbit'`，对应的插件必须已启用。 |
| `pubSubChannel` | `'cute-tcp:pub_sub'` | Redis 频道名，或 RabbitMQ fanout exchange 的名称，用于 worker 之间传递控制消息。 |
| `pubSubClient` | `''` | 多实例 `egg-redis` / `egg-rabbitmq` 配置下的实例名，即 `app.redis.get('r1')` 中的 `'r1'`。只有单实例时留空。 |
| `eventSend` | `'client.send'` | 发布/订阅消息中表示“向设备发送数据”的 `type`。 |
| `eventKickout` | `'client.kickout'` | 发布/订阅消息中表示“踢设备下线”的 `type`。 |
| `client` | – | 单个 TCP 服务。 |
| `clients` | – | 多个 TCP 服务，以名称为 key。 |

### 单个客户端配置项

插件不提供 `client` / `clients` 的默认值，请在自己的配置中填写。其中 `port`、`idleTimeout`、`sessionKeyCacheKey`、`sessionIdCacheKey` 必填，`inChain` / `outChain` 必须是数组（没有就写 `[]`）。“示例值”列是上面示例配置里使用的值。

| 配置项 | 示例值 | 说明 |
| --- | --- | --- |
| `port` | `1883` | 监听的 TCP 端口，必填。 |
| `protocol` | `'ect'` | 设备协议标识。发布/订阅消息会携带它，因此不同协议的设备互不干扰。使用单个 `client` 时不填会回退为 `'ect'`；使用 `clients` 时始终等于客户端的 key。 |
| `enableDispatchQueue` | `false` | 对**同一连接收到的数据**严格串行处理。能保证顺序，但单个设备突发大量数据时会在内存中排队。它不会为 `send()` 排序，见[顺序](#sessionhubsendsessionkey-message)。 |
| `idleTimeout` | `300` | 空闲超时，单位**秒**，必须是正整数，必填。超过该时间没有收到设备数据，连接会被关闭。服务端下发的数据不会重置它。 |
| `keepAlive` | `60000` | TCP keep-alive 探测的初始延迟，单位**毫秒**。 |
| `sessionRedisClient` | `''` | 存放会话的 `egg-redis` 实例名，即 `app.redis.get('r1')` 中的 `'r1'`。留空使用默认实例。 |
| `sessionKeyCacheKey` | `'tcp:{ect}:session:key'` | `sessionKey → sessionId` 映射的 Redis key 前缀，必填，各客户端之间必须唯一。 |
| `sessionIdCacheKey` | `'tcp:{ect}:session:id'` | `sessionId → session` 映射的 Redis key 前缀，必填，各客户端之间必须唯一。 |
| `publishChannel` | `''` | [`sessionHub.publish()`](#sessionhubpublishsession-data-options) 的推送目标：Redis 频道名，或 RabbitMQ topic exchange 的名称。留空表示该客户端不启用。不能与 `pubSubChannel` 相同，否则应用无法启动。多个客户端可以共用同一个值，消费方通过消息里的 `protocol` 字段区分。 |
| `parserPath` | `''` | 解析器类所在目录，相对于应用根目录。 |
| `chainPath` | `''` | 处理器类所在目录，相对于应用根目录。 |
| `inChain` | `[]` | 入站链处理器名称，按数组顺序执行。 |
| `outChain` | `[]` | 出站链处理器名称，按数组顺序执行。 |
| `tls` | `{ enable: false }` | TLS 设置，见 [TLS](#tls)。 |

处理器的名称就是 Egg 加载器给它的文件起的名字：`dispatcher.js` → `dispatcher`，`in/auth.js` → `in.auth`。

## TLS

在客户端上设置 `tls.enable`，该服务就会使用 TLS 而不是明文 TCP。处理器、会话、发布/订阅的行为完全不变，处理器拿到的是解密后的数据。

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
      key: 'config/certs/server.key',   // 文件路径（绝对路径或相对应用根目录）、PEM 字符串或 Buffer
      cert: 'config/certs/server.crt',
    },
  },
};
```

- `key`、`cert`、`ca`、`pfx` 可以是文件路径、PEM 字符串或 `Buffer`。`key` 和 `pfx` 还支持 Node 的对象形式 `[{ pem, passphrase }]` / `[{ buf, passphrase }]`，其中 `pem` / `buf` 同样可以是文件路径、PEM 字符串或 Buffer。`tls` 中的其他选项会原样传给 Node 的 [`tls.createServer()`](https://nodejs.org/api/tls.html#tlscreateserveroptions-secureconnectionlistener)，因此 `minVersion`、`ciphers`、`handshakeTimeout`、`requestCert` + `ca`（双向 TLS）等都可以使用。
- 一个端口要么是明文 TCP，要么是 TLS，不能两者兼有。需要两者时请配置两个 `clients`。
- 需要 TLS 的每个客户端都要自行写 `tls: { enable: true, key, cert }`。
- 握手失败（明文 TCP 连到 TLS 端口、端口扫描等）会以 warn 级别记录日志并丢弃连接。
- 设备固件必须支持 TLS 并信任你的证书。
- 双向 TLS 下，如需在处理器中读取设备证书，使用 `sessionHub.getPeerCertificate(sessionId)`。
- 证书只在启动时读取一次，续期后需要重启 worker。

本地试用：

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout server.key -out server.crt -days 365 -subj "/CN=localhost"
openssl s_client -connect 127.0.0.1:8883
```

## 处理器

入站链或出站链的处理器继承 `Chain` 并实现：

```js
async handle(session, message, sessionHub)
```

- 处理器实例每个客户端只创建一次，由所有连接共用，所以必须保持无状态。每个连接自己的状态请存放在 `session` 上。
- 返回 `undefined`，或返回对象 `{ message, break }`：
  - `message`：替换传给下一个处理器的消息。
  - `break: true`：终止本条链中剩余的处理器。
- 如果处理器**抛出异常**，错误会被记录，整条链中止：
  - 入站链：当前消息被丢弃（会话的 Redis 续期仍会执行）；
  - 出站链：不会向 socket 写入任何数据，`send()` 返回 `false`。
- 出站链最后返回的内容必须是 `Buffer` 或 `string`。

### 粘包与分包

插件把 socket 收到的原始数据块原样交给你，如何分帧由你决定，推荐放在入站链的第一个处理器里。channel 提供了 `session.channel.frameBuf` 用来保存未完成的帧。读取并更新这个缓冲区的过程中不要 `await` 任何东西，否则连续收到的两个数据块会互相覆盖状态。分帧处理器可以把一个数组（零个或多个帧）作为 `message` 返回，让后续处理器去遍历它。

### 解析器

`parserPath` 下继承 `Parser`（`encode` / `decode`）的类会被实例化，并以 `app.tcp.parser.<name>`（或 `app.tcp.get('<client>').parser.<name>`）的形式暴露。插件自身从不调用它们，请在处理器中使用。

## 会话

每个连接都会得到一个 `session`，包含 `sessionId`（由 `app.snowflake` 生成）、`protocol`、`clientIp`、`clientPort`、`connectTime`，以及一个空的 `sessionKey`。只有注册之后，才能通过设备标识找到它。`connectTime` 和 `registerTime` 是 UTC 时间，格式为 `YYYY-MM-DD HH:mm:ss`。

### `sessionHub.register(session)`

在设备鉴权通过、`session.sessionKey` 已设置之后调用。它会：

1. 在当前进程内建立 `sessionKey → session` 的映射；
2. 写入两条 Redis 记录；
3. 广播上线事件，让其他 worker / 机器丢弃该设备同一 key 的旧会话；
4. 关闭当前进程内同一 key 的旧会话。

### `sessionHub.send(sessionKey, message)`

执行出站链，并写入设备连接。

- 设备连接在当前进程：数据交给 socket 后返回 `true`（连接已不存在或出站链失败则返回 `false`）。
- 设备连接在其他地方：命令通过发布/订阅发布出去，由持有该连接的 worker 发送。此时 `true` 仅表示“已发布”，不代表设备已收到。`false` 表示 Redis 中没有该设备的在线记录，或发生了错误。

**顺序。** 每次 `send()` 都会独立执行出站链，链执行完毕后才写入 socket。如果出站链的处理器里有异步操作（调用远程服务加密、查询数据库等），连续调用 `send(A)`、`send(B)` **不保证**设备按此顺序收到。如果协议要求严格有序：

- 先 `await` 前一个 `send()`，再调用下一个；或者
- 把多条指令合并成一条消息。

不同进程通过发布/订阅发布的消息之间同样没有确定的顺序。

### 其他方法

- `sessionHub.getSession(sessionKey)`：当前进程内的会话，没有则为 `null`。
- `sessionHub.getKeys()`：连接在当前进程的设备标识列表。
- `sessionHub.getPeerCertificate(sessionId)`：开启双向 TLS 时，通过 TLS 连接的设备的证书；会话已不存在或连接不是 TLS 时返回 `null`。返回空对象表示设备没有出示证书。
- `sessionHub.kickout(sessionKey)`：断开设备。连接在当前进程内被关闭，或命令已发布给各 worker 时返回 `true`（不代表设备已经下线）；设备没有在线记录或发生错误时返回 `false`。

## 推送给下游系统

处理器除了回复设备，往往还要把处理后的数据交给其他系统（统计服务、规则引擎、入库服务等）。`sessionHub.publish()` 通过与发布/订阅相同的后端（Redis 或 RabbitMQ）完成这件事，你不需要自己操作 Redis / RabbitMQ，切换 `pubSubType` 时它也会一起切换。

### 配置

在每个需要向下游推送数据的客户端上设置 `publishChannel`（写在 `client` 里，或 `clients` 的每个条目里）：

```js
exports.tcp = {
  pubSubType: 'redis',               // 或 'rabbit'
  pubSubChannel: 'cute-tcp:pub_sub', // worker 之间的控制消息
  client: {
    // ...
    publishChannel: 'cute-tcp:uplink', // 给下游系统的数据
  },
};
```

- 它是 Redis 频道名，或 RabbitMQ **topic** exchange 的名称。
- 它按客户端配置。多个客户端可以共用同一个值（消费方通过消息里的 `protocol` 字段区分），也可以各用各的。
- 每个客户端的值都必须与 `pubSubChannel` 不同，否则应用无法启动。
- 留空（默认）表示该客户端不启用：`publish()` 会抛出错误。
- 本插件的 worker 不会订阅它，订阅的是你的下游服务。

### `sessionHub.publish(session, data, options)`

```js
await sessionHub.publish(session, data, { routingKey: 'ect.location' });
```

| 参数 | 说明 |
| --- | --- |
| `session` | 数据来源的会话。 |
| `data` | 任意可 JSON 序列化的内容。`Buffer` 会变成 `{ "type": "Buffer", "data": [...] }`，请先转成十六进制字符串或对象。 |
| `options.routingKey` | 仅 RabbitMQ 使用，Redis 会忽略。库不会替你填默认值，由你决定它是什么，不传则为空字符串。 |

下游服务收到的 JSON：

```json
{
  "protocol": "ect",
  "sessionKey": "<设备标识>",
  "sessionId": 123456789,
  "time": 1700000000000,
  "data": { }
}
```

`time` 是发布时间，单位毫秒，自 1970 年起算。

### 推荐写法：独立的 publisher 处理器

把推送放在入站链最后的一个独立处理器里，前一个处理器把结果作为 `message` 返回：

```js
// app/tcp/chain/dispatcher.js
const { Chain } = require('egg-cute-tcp');

class Dispatcher extends Chain {
  async handle(session, message, sessionHub) {
    const result = await this.ctx.service.device.handle(session, message);
    if (!result) return { break: true }; // 没有需要推送的内容
    return { message: result };          // 传给下一个处理器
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

### 两种后端的行为

| | Redis | RabbitMQ |
| --- | --- | --- |
| 目标 | 向频道 `publishChannel` 执行 `PUBLISH` | 名为 `publishChannel` 的 **topic** exchange |
| `routingKey` | 忽略 | 用于路由 |
| 声明 | – | 首次发布时声明 exchange（持久化），`restart()` 之后会重新声明。如果同名 exchange 已存在且参数不同，broker 会拒绝 |
| 持久化 | 无：发出即忘，不保存任何内容 | 消息以持久化方式发布 |
| 没有消费者 | 消息丢失 | 没有绑定队列时，broker 会丢弃消息 |

消费端：

- **Redis**：`SUBSCRIBE` 订阅 `publishChannel`。当时没有订阅的服务会错过消息。如果不能接受，请在自己的处理器里改为写入 Redis Stream 或队列。
- **RabbitMQ**：声明一个持久化队列，并用绑定键绑定到该 exchange，例如 `ect.*`、`ect.location`，或用 `#` 接收全部。`routingKey` 为空的消息只会被绑定键为 `#` 的队列匹配，所以要么每次都传 `routingKey`，要么用 `#` 绑定。要做到消息不丢，exchange（持久化）、消息（持久化）、队列（持久化）三者缺一不可。

### 注意事项

- **错误。** `publishChannel` 未配置或后端出错时，`publish()` 会抛出异常。在入站链中，这会被记录并中止后续处理器；如果它是最后一个处理器，不会再有别的损失。
- **延迟。** `await publish()` 会延迟链中后续处理器和会话的 Redis 续期；开启 `enableDispatchQueue` 时还会延迟该设备的下一条消息。不想等待的话，可以不加 `await`，自己加 `.catch()` 记录日志。
- **顺序。** `enableDispatchQueue: false` 时，同一设备的多条消息是并发处理的，发布顺序可能和到达顺序不同。下游系统需要原始顺序时，请开启串行队列。

## 集群

### 发布/订阅消息

每个 worker 都会订阅 `pubSubChannel`：Redis 频道，或 RabbitMQ 的非持久化 fanout exchange（每个 worker 一个独占的临时队列）。不使用本库的程序，只要向它发布 JSON 文本，就可以控制设备：

```json
{ "type": "client.send", "protocol": "ect", "sessionKey": "<设备标识>", "message": { } }
```

```json
{ "type": "client.kickout", "protocol": "ect", "sessionKey": "<设备标识>" }
```

`type` 必须等于 `eventSend` / `eventKickout`。`message` 要经过 JSON 序列化，因此必须是可 JSON 序列化的。

设备在新的 worker 上注册时，内部的 `client.connected` 消息会让其他 worker 关闭该设备的旧会话。只有比新会话更旧的会话才会被踢，因此快速重连的设备不会把自己踢下线。

### Redis 数据

| Key | Value |
| --- | --- |
| `<sessionKeyCacheKey>:<sessionKey>` | `sessionId` |
| `<sessionIdCacheKey>:<sessionId>` | JSON 格式的会话 |

TTL 为 1.5 × `idleTimeout`。设备发送数据时会续期，且最多每 0.5 × `idleTimeout` 续期一次，所以只要连接还活着，Redis 就不会忘记这个设备。

### Redis Cluster

两个 key 会在 Lua 脚本中一起使用，所以必须落在同一个 slot。请把协议放进 hash tag：

```js
sessionKeyCacheKey: 'tcp:{swd}:session:key',
sessionIdCacheKey: 'tcp:{swd}:session:id',
```

### RabbitMQ 重连

仅在 `pubSubType` 为 `rabbit` 时需要（Redis 客户端会自行重新订阅）。`egg-rabbitmq` 重新建立连接后，请调用：

```js
// 在 rabbit 插件的重连回调（async 函数）中
await app.tcpPubSub?.restart?.();
```

连接中断期间广播的消息会丢失。

## 生命周期

- TCP 服务与发布/订阅订阅在 `app.ready` 时启动。如果端口无法绑定或订阅失败，worker 会记录错误并以退出码 1 退出。
- 关闭时，服务停止接受新连接，并关闭所有会话。
- 插件只在应用 worker 中运行（不在 agent 中运行）。

## TypeScript

```ts
import { Chain, TcpSession, TcpSessionHub } from 'egg-cute-tcp';

export default class Publisher extends Chain {
  async handle(session: TcpSession, message, sessionHub: TcpSessionHub) {
    await sessionHub.publish(session, message, { routingKey: `${session.protocol}.uplink` });
  }
}
```

## 问题与建议

请在[这里](https://github.com/wadezha/egg-cute-tcp/issues)提交 issue。

## 许可证

[MIT](LICENSE)