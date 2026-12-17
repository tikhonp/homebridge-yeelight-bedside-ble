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
  fields = {}
  getCharacteristic(key) {
    return this.fields[key] ??= {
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

const randomAddress = () => randomBytes(6).toString('hex').match(/../g).join(':')

async function setup(t, entries = [{ address: randomAddress() }], cached = [], directory) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  if (!directory) {
    directory = mkdtempSync(join(tmpdir(), 'bedside-'))
    t.after(() => rmSync(directory, { recursive: true }))
  }
  const api = new EventEmitter()
  const added = [], removed = [], updated = [], errors = [], links = []
  const { pluginAlias, pluginType } = require('./config.schema.json')
  assert.equal(pluginType, 'platform')
  api.hap = {
    Service: { Lightbulb: 'light', AccessoryInformation: 'info' },
    Characteristic: new Proxy({}, { get: (_, key) => key }),
    uuid: { generate: key => key },
    HapStatusError: Error, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 }
  }
  api.user = { storagePath: () => directory }
  api.platformAccessory = class {
    info = new Service()
    constructor(name, uuid) { this.displayName = name; this.UUID = uuid }
    updateDisplayName(name) { this.displayName = name }
    getService(key) { return this[key] }
    addService(key) { return this[key] = new Service() }
  }
  api.registerPlatformAccessories = (plugin, alias, list) => {
    assert.equal(plugin, require('./package.json').name)
    assert.equal(alias, pluginAlias)
    added.push(...list)
  }
  api.updatePlatformAccessories = list => updated.push(...list)
  api.unregisterPlatformAccessories = (_, alias, list) => removed.push(...list)
  api.registerPlatform = (name, Platform) => {
    assert.equal(name, pluginAlias)
    const log = { info() {}, warn() {}, error(message) { errors.push(message) } }
    const platform = new Platform(log, { lamps: entries }, api, class extends Link {
      async open() { links.push(this) }
    })
    for (const accessory of cached) platform.configureAccessory(accessory)
  }
  register(api)
  t.after(() => api.emit('shutdown'))
  api.emit('didFinishLaunching')
  await settle()
  return {
    api, directory, added, removed, updated, errors, links,
    get link() { return links.at(-1) },
    fields: (added[0] ?? updated[0])?.light.fields
  }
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

test('bad settings skip this lamp without stopping Homebridge', async t => {
  const { schema } = require('./config.schema.json')
  const pattern = schema.properties.lamps.items.properties.address.pattern
  assert.ok(new RegExp(pattern).test(randomAddress()))
  const light = new Service()
  const cached = [{ UUID: 'old', getService: () => light }]
  const lamp = await setup(t, [null, {}, { address: 'invalid' }, { address: randomAddress() }], cached)
  assert.throws(light.fields.On.get, /-70402/)
  assert.throws(() => light.fields.On.set(true), /-70402/)
  assert.equal(lamp.errors.length, 3)
  assert.deepEqual(lamp.removed, [])
  assert.equal(lamp.added.length, 1)
  assert.equal(lamp.links.length, 1)
})

test('restores a renamed lamp once, keeps its pairing and removes stale lamps', async t => {
  const address = randomAddress()
  const first = await setup(t, [{ address }, { address: randomAddress() }])
  assert.equal(first.added.length, 2)
  const light = first.added[0].light
  first.api.emit('shutdown')
  assert.ok(first.links.every(link => link.closed))
  t.mock.timers.reset()
  const next = await setup(t, [{ address: address.toUpperCase(), name: 'Reading' }, { address }], first.added, first.directory)
  assert.deepEqual(next.added, [])
  assert.deepEqual(next.updated, [first.added[0]])
  assert.equal(next.updated[0].displayName, 'Reading')
  assert.equal(next.updated[0].light, light)
  assert.deepEqual(next.removed, [first.added[1]])
  assert.equal(next.links.length, 1)
  assert.deepEqual(next.link.writes[0], first.links[0].writes[0])
  next.link.notify(frame(0x63, 4))
  next.link.notify(white)
  assert.equal(next.fields.Brightness.get(), 95)
})

test('an empty list removes cached lamps and opens no connections', async t => {
  const cached = [{ UUID: 'old', getService() {} }]
  const result = await setup(t, [], cached)
  assert.deepEqual(result.removed, cached)
  assert.deepEqual(result.links, [])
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
