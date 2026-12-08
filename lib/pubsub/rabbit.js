'use strict';
const assert = require('assert');
const rabbitSubscribe = Symbol('cuteTcp#rabbitSubscribe');

class PubSubRabbit {
  constructor(app, config) {
    this.app = app;
    this.config = config;
    this.exchange = config.pubSubChannel;
    this.ch = null;
    this.onMessage = null;
    this.consumerTag = null;
    // 已声明过的非控制通道 exchange, 避免每次发布都 assertExchange
    this.asserted = new Set();
  }

  getChannel() {
    const r = this.config.pubSubClient ? this.app.rabbit.get(this.config.pubSubClient) : this.app.rabbit;
    this.ch = r.ch || r; // v2: { conn, ch }; v1: 直接是 channel
  }

  async start(onMessage) {
    assert(this.app.rabbit, '[egg-cute-tcp] pubSubType is rabbit, but app.rabbit is not found, please enable the rabbit plugin');
    this.onMessage = onMessage;
    this.getChannel();
    await this[rabbitSubscribe]();
  }

  async cancel() {
    if (!this.consumerTag) return;
    const tag = this.consumerTag;
    this.consumerTag = null;
    try { await this.ch.cancel(tag); } catch (_) {}   // channel 已坏时会抛, 忽略
  }

  // egg-rabbitmq 库重连成功后调用: app.tcpPubSub && app.tcpPubSub.restart()
  async restart() {
    if (!this.onMessage) return;
    await this.cancel();        // 旧 channel 仍然存活时避免重复消费
    this.getChannel();
    this.asserted.clear();      // 新 channel 上重新声明 exchange
    await this[rabbitSubscribe]();
  }

  async [rabbitSubscribe]() {
    // fanout + 每个 worker 一个独占临时队列 = 广播给所有 worker
    await this.ch.assertExchange(this.exchange, 'fanout', { durable: false });
    const { queue } = await this.ch.assertQueue('', { exclusive: true, autoDelete: true });
    await this.ch.bindQueue(queue, this.exchange, '');
    const ok = await this.ch.consume(queue, msg => {
      if (msg && this.onMessage) this.onMessage(msg.content);
    }, { noAck: true });
    this.consumerTag = ok.consumerTag;
  }

  /**
   * 发布消息
   * 1. 控制消息(默认): publish(payload), 发到 pubSubChannel 对应的 fanout exchange
   * 2. 业务消息: publish(payload, 'cute-tcp:uplink', { routingKey, type: 'topic', durable: true, persistent: true })
   *    非控制通道的 exchange 首次发布前会按 type / durable 声明一次, 同名 exchange 参数必须一致, 否则 broker 会报错
   * 注意: exchange 没有绑定任何队列时, 发布的消息会被 broker 直接丢弃, 下游服务需自己声明队列并绑定
   */
  async publish(payload, channel = this.exchange, { routingKey = '', type = 'fanout', durable = false, persistent = false } = {}) {
    if (channel !== this.exchange && !this.asserted.has(channel)) {
      await this.ch.assertExchange(channel, type, { durable });
      this.asserted.add(channel);
    }
    const ok = this.ch.publish(channel, routingKey, Buffer.from(JSON.stringify(payload)), { persistent, contentType: 'application/json' });
    if (ok) return ok;
    this.app.coreLogger.warn(`[egg-cute-tcp] publish to ${channel} failed, maybe the channel is full`);
    return ok;
  }

  async stop() {
    await this.cancel();
    this.onMessage = null; // 之后即使被调用 restart 也不会再订阅
    this.asserted.clear();
  }
}

module.exports = PubSubRabbit;