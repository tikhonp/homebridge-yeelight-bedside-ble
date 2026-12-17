const { setTimeout: sleep } = require('node:timers/promises')
const { randomBytes } = require('node:crypto')
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const BlueZ = require('./bluez')
const { frame, decodeState, commands } = require('./protocol')

function clientId(directory, serial) {
  const file = join(directory, 'yeelight-bedside-' + serial + '.id')
  try {
    writeFileSync(file, randomBytes(16), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const id = readFileSync(file)
  if (id.length !== 16) throw new Error('Invalid bedside lamp pairing ID')
  return id
}

class Bedside {
  constructor(log, config, api, Transport = BlueZ) {
    this.address = String(config.address ?? '').trim().toUpperCase()
    if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(this.address)) {
      log.error('Enter the Bluetooth address for the bedside lamp')
      return
    }
    this.log = log
    this.Transport = Transport
    this.retry = 2000
    const serial = this.address.replaceAll(':', '')
    try {
      this.id = clientId(api.user.storagePath(), serial)
    } catch (error) {
      log.error('Cannot load the bedside lamp pairing ID: %s', error.message)
      return
    }
    const { Service, Characteristic: C, HapStatusError, HAPStatus } = api.hap
    this.info = new Service.AccessoryInformation()
      .setCharacteristic(C.Manufacturer, 'Yeelight')
      .setCharacteristic(C.Model, 'Bedside Lamp BLE')
      .setCharacteristic(C.SerialNumber, serial)
    this.light = new Service.Lightbulb(config.name)
    this.state = { On: false, Brightness: 100, Hue: 0, Saturation: 0, ColorTemperature: 154 }
    this.fields = {}
    for (const key of Object.keys(this.state)) {
      this.fields[key] = this.light.getCharacteristic(C[key])
        .onGet(() => {
          if (!this.ready) throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
          return this.state[key]
        })
        .onSet(async value => {
          if (!this.ready || !await this.set(key, value)) {
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
          }
        })
    }
    this.fields.ColorTemperature.setProps({ minValue: 154, maxValue: 500 })
    api.once('didFinishLaunching', () => this.connect())
    api.once('shutdown', () => {
      this.stopped = true
      clearTimeout(this.reconnect)
      this.disconnect()
    })
  }

  getServices() {
    return this.light ? [this.info, this.light] : []
  }

  connect() {
    if (this.stopped) return
    const link = new this.Transport(
      bytes => { if (link === this.link) this.receive(bytes) },
      error => { if (link === this.link) this.disconnect(error) }
    )
    this.link = link
    this.watch(30000, 'Lamp discovery or connection timed out')
    link.open(this.address).then(() => {
      if (link !== this.link) return
      this.watch(15000, 'No pairing reply. Switch the lamp on and close the phone app')
      return link.write(frame(0x67, ...this.id))
    }).catch(error => {
      if (link === this.link) this.disconnect(error)
    })
  }

  watch(ms, message) {
    clearTimeout(this.timeout)
    this.timeout = setTimeout(() => this.disconnect(new Error(message)), ms)
  }

  disconnect(error) {
    clearTimeout(this.timeout)
    clearTimeout(this.refresh)
    clearTimeout(this.flushTimer)
    this.ready = this.authorized = false
    const link = this.link
    this.link = null
    link?.close(Boolean(error))
    this.batch?.resolve(false)
    this.writing?.resolve(false)
    this.batch = this.writing = null
    if (!this.stopped) {
      this.log.warn('%s. Retrying in %ds', error.message || error.type || String(error), this.retry / 1000)
      this.reconnect = setTimeout(() => this.connect(), this.retry)
      this.retry = Math.min(this.retry * 2, 60000)
    }
  }

  receive(bytes) {
    if (bytes.length !== 18 || bytes[0] !== 0x43) return
    if (bytes[1] === 0x63) {
      switch (bytes[2]) {
        case 1:
          this.log.info('Press the smaller Mode button once while the lamp pulses')
          this.watch(30000, 'Pairing timed out')
          return
        case 2:
        case 4:
          this.authorized = true
          return this.query()
        case 6:
          return this.disconnect(new Error('Pairing refused (06). Switch the lamp on before pairing'))
        default:
          return this.disconnect(new Error('Lamp ended authorization (status ' + bytes[2] + ')'))
      }
    }
    const reading = decodeState(bytes)
    if (!this.authorized || !reading) return
    clearTimeout(this.timeout)
    if (!this.ready) this.log.info('Connected to bedside lamp')
    this.ready = true
    this.retry = 2000
    Object.assign(this.state, reading)
    for (const [key, value] of Object.entries(this.state)) this.fields[key].updateValue(value)
    this.scheduleQuery(30000)
  }

  scheduleQuery(delay) {
    clearTimeout(this.refresh)
    this.refresh = setTimeout(() => this.query(), delay)
  }

  query() {
    const link = this.link
    this.watch(4000, 'No lamp state received')
    link.write(frame(0x44)).catch(error => {
      if (this.link === link) this.disconnect(error)
    })
  }

  // Combine the separate HomeKit hue/saturation writes and slider bursts.
  set(key, value) {
    if (!this.batch) {
      this.batch = { ...Promise.withResolvers(), change: {} }
      if (!this.writing) this.flushTimer = setTimeout(() => this.flush(), 70)
    }
    this.batch.change[key] = value
    return this.batch.promise
  }

  async flush() {
    const link = this.link
    const batch = this.batch
    this.writing = batch
    this.batch = null
    clearTimeout(this.refresh)
    try {
      for (const bytes of commands(batch.change, this.state)) {
        await link.write(bytes)
        if (link !== this.link) return
        // Plan queued writes from acknowledged commands until the lamp reports back.
        if (bytes[1] === 0x40) this.state.On = bytes[2] === 1
        else Object.assign(this.state, batch.change)
        // BlueZ acknowledges before the lamp finishes fading in. A second
        // command during that transition can be accepted but ignored.
        await sleep(bytes[1] === 0x40 ? 1400 : 150)
        if (link !== this.link) return
      }
      batch.resolve(true)
      this.writing = null
      if (this.batch) this.flushTimer = setTimeout(() => this.flush(), 70)
      else this.scheduleQuery(350)
    } catch (error) {
      if (link === this.link) this.disconnect(error)
    }
  }
}

module.exports = api => api.registerAccessory('YeelightBedsideBLE', Bedside)
