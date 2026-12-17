const register = require('./index')
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomBytes } = require('node:crypto')
const { setImmediate: settle } = require('node:timers/promises')
const { frame, commands, decodeState } = require('./protocol')

const white = Buffer.from('43450102000000005f0c801d000000000000', 'hex')
const blue = Buffer.from('434501014080ff005500001d000000000000', 'hex')

test('bedside wire format and state offsets', () => {
  assert.equal(frame(0x44).toString('hex'), '434400000000000000000000000000000000')
  assert.deepEqual(decodeState(white), { On: true, Brightness: 95, ColorTemperature: 313, Saturation: 0 })
  assert.deepEqual(decodeState(blue), { On: true, Brightness: 85, ColorTemperature: 154, Hue: 220, Saturation: 75 })
  for (const invalid of [white.subarray(0, 10), frame(0x45, 3), frame(0x63, 2), frame(0x45, 1, 1, 0, 0, 0, 0, 101)]) {
    assert.equal(decodeState(invalid), undefined)
  }
})

test('power, zero brightness, and combined colors', () => {
  const on = decodeState(white)
  assert.deepEqual(commands({ Brightness: 30 }, { On: false }), [frame(0x40, 1), frame(0x42, 30)])
  assert.deepEqual(commands({ Brightness: 0 }, on), [frame(0x40, 2)])
  assert.deepEqual(commands({ On: false, Brightness: 60 }, on), [frame(0x40, 2)])
  assert.deepEqual(commands({ Hue: 220, Saturation: 75, Brightness: 85 }, on), [frame(0x41, 64, 128, 255, 0, 85)])
  assert.deepEqual(commands({ ColorTemperature: 250, Brightness: 95 }, on), [frame(0x43, 15, 160, 95)])
  assert.deepEqual(commands({ Hue: 360, Saturation: 100 }, on), [frame(0x41, 255, 0, 0)])
})

class Service {
  setCharacteristic() { return this }
  getCharacteristic() {
    return {
      onGet(fn) { this.get = fn; return this },
      onSet(fn) { this.set = fn; return this },
      setProps() {},
      updateValue(value) { this.value = value }
    }
  }
}

class Link {
  constructor(notify, drop) {
    this.notify = notify
    this.drop = drop
    this.writes = []
  }
  async open() {}
  async write(bytes) { this.writes.push(bytes) }
  close() { this.closed = true }
}

async function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const directory = mkdtempSync(join(tmpdir(), 'bedside-'))
  const api = new EventEmitter()
  api.hap = {
    Service: { Lightbulb: Service, AccessoryInformation: Service },
    Characteristic: {}, HapStatusError: Error, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 }
  }
  api.user = { storagePath: () => directory }
  const address = randomBytes(6).toString('hex').match(/../g).join(':')
  let lamp
  api.registerAccessory = (name, Accessory) => {
    assert.equal(name, 'YeelightBedsideBLE')
    lamp = new Accessory({ info() {}, warn() {} }, { address, name: 'Light' }, api, Link)
  }
  register(api)
  t.after(() => {
    api.emit('shutdown')
    rmSync(directory, { recursive: true })
  })
  api.emit('didFinishLaunching')
  await settle()
  return lamp
}

test('pairing gates reads, disconnect invalidates state, reconnect reuses the ID', async t => {
  const lamp = await setup(t)
  const first = lamp.link
  const auth = first.writes[0]
  assert.equal(auth.length, 18)
  assert.equal(auth.readUInt16BE(), 0x4367)
  first.notify(frame(0x63, 1))
  first.notify(white)
  assert.throws(lamp.fields.On.get, /-70402/)
  first.notify(frame(0x63, 2))
  assert.deepEqual(first.writes[1], frame(0x44))
  first.notify(white)
  assert.equal(lamp.fields.Brightness.get(), 95)
  first.notify(blue)
  assert.equal(lamp.fields.Brightness.value, 85)
  const pending = lamp.fields.On.set(false)
  first.drop(new Error('link lost'))
  await assert.rejects(pending, /-70402/)
  assert.throws(lamp.fields.On.get, /-70402/)
  t.mock.timers.tick(2000)
  await settle()
  assert.deepEqual(lamp.link.writes[0], auth)
  lamp.link.notify(frame(0x63, 4))
  lamp.link.notify(blue)
  first.notify(white)
  assert.equal(lamp.fields.Brightness.get(), 85)
})

test('coalesces slider writes, reads back and expires an unresponsive session', async t => {
  const lamp = await setup(t)
  const link = lamp.link
  link.notify(frame(0x63, 4))
  link.notify(white)
  const changes = Promise.all([lamp.fields.Brightness.set(60), lamp.fields.Brightness.set(70)])
  t.mock.timers.tick(70)
  await settle()
  assert.deepEqual(link.writes.slice(2), [frame(0x42, 70)])
  t.mock.timers.tick(150)
  await changes
  t.mock.timers.tick(350)
  assert.deepEqual(link.writes[3], frame(0x44))
  t.mock.timers.tick(4000)
  assert.ok(link.closed)
  await assert.rejects(lamp.fields.On.set(true), /-70402/)
})

test('pairing refusal does not send controls', async t => {
  const lamp = await setup(t)
  const link = lamp.link
  link.notify(frame(0x63, 6))
  assert.ok(link.closed)
  assert.equal(link.writes.length, 1)
  assert.throws(lamp.fields.On.get, /-70402/)
})

test('bad settings skip this lamp without stopping Homebridge', () => {
  const { pluginAlias, pluginType, schema } = require('./config.schema.json')
  assert.equal(pluginType, 'accessory')
  assert.ok(new RegExp(schema.properties.address.pattern).test(Array(6).fill('aB').join(':')))
  register({
    registerAccessory(name, Accessory) {
      assert.equal(name, pluginAlias)
      const errors = []
      for (const address of [undefined, 123, 'invalid']) {
        const lamp = new Accessory({ error: message => errors.push(message) }, { address })
        assert.deepEqual(lamp.getServices(), [])
      }
      assert.equal(errors.length, 3)
    }
  })
})

test('off then on during a fade sends both commands before readback', async t => {
  const lamp = await setup(t)
  const link = lamp.link
  link.notify(frame(0x63, 4))
  link.notify(white)
  const off = lamp.fields.On.set(false)
  t.mock.timers.tick(70)
  const on = lamp.fields.On.set(true)
  await off
  t.mock.timers.tick(70)
  assert.deepEqual(link.writes.slice(2), [frame(0x40, 2), frame(0x40, 1)])
  link.drop(new Error('link lost during fade'))
  await assert.rejects(on, /-70402/)
  t.mock.timers.tick(2000)
  await settle()
  lamp.link.notify(frame(0x63, 4))
  lamp.link.notify(white)
  assert.equal(lamp.fields.On.get(), true)
})

test('separate hue and saturation writes use the last acknowledged color', async t => {
  const lamp = await setup(t)
  const link = lamp.link
  link.notify(frame(0x63, 4))
  link.notify(white)
  const hue = lamp.fields.Hue.set(120)
  t.mock.timers.tick(70)
  const saturation = lamp.fields.Saturation.set(100)
  await hue
  t.mock.timers.tick(70)
  await saturation
  assert.deepEqual(link.writes.at(-1), frame(0x41, 0, 255, 0))
})

test('reset a preconnected lamp only after failure', async () => {
  const BlueZ = require('./bluez')
  for (const failed of [true, false]) {
    const calls = []
    const link = Object.assign(Object.create(BlueZ.prototype), {
      bedside: true,
      async call(path, iface, method) { calls.push(method) },
      bus: { disconnect() { calls.push('close') } }
    })
    await link.close(failed)
    assert.deepEqual(calls, failed ? ['Disconnect', 'close'] : ['close'])
  }
})
