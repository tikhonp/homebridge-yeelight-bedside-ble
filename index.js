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

const plugin = 'homebridge-yeelight-bedside-ble'
const platform = 'YeelightBedsideBLE'
const initialState = { On: false, Brightness: 100, Hue: 0, Saturation: 0, ColorTemperature: 154 }

class BedsidePlatform {
  constructor(log, config, api, Transport = BlueZ) {
    this.hap = api.hap
    this.cached = new Map()
    const lamps = []
    api.once('shutdown', () => {
      for (const lamp of lamps) lamp.stop()
    })
    api.once('didFinishLaunching', () => {
      if (!Array.isArray(config?.lamps)) return log.error('Set up the lamps in Homebridge UI')
      const seen = new Set()
      let invalid = false
      for (const entry of config.lamps) {
        const address = String(entry?.address ?? '').trim().toUpperCase()
        if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(address)) {
          invalid = true
          log.error('Enter the Bluetooth address for the bedside lamp')
          continue
        }
        if (seen.has(address)) continue
        seen.add(address)
        const uuid = api.hap.uuid.generate(platform + ':' + address)
        const cached = this.cached.get(uuid)
        this.cached.delete(uuid)
        try {
          const name = String(entry.name ?? '').trim() || 'Bedside Lamp'
          const accessory = cached ?? new api.platformAccessory(name, uuid)
          const lamp = new Bedside(log, api, accessory, name, address, Transport)
          if (cached) api.updatePlatformAccessories([accessory])
          else api.registerPlatformAccessories(plugin, platform, [accessory])
          lamps.push(lamp)
          lamp.connect()
        } catch (error) {
          log.error('Cannot start bedside lamp: %s', error.message)
        }
      }
      // A typo in the config shouldn't remove a lamp from Apple Home.
      if (!invalid && this.cached.size) {
        try {
          api.unregisterPlatformAccessories(plugin, platform, [...this.cached.values()])
          this.cached.clear()
        } catch (error) {
          log.error('Cannot remove cached lamps: %s', error.message)
        }
      }
    })
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory)
    // Reject commands until this lamp has a working connection.
    const { Service, Characteristic, HapStatusError, HAPStatus } = this.hap
    const light = accessory.getService(Service.Lightbulb)
    if (!light) return
    const offline = () => { throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE) }
    for (const key of Object.keys(initialState)) {
      light.getCharacteristic(Characteristic[key]).onGet(offline).onSet(offline)
    }
  }
}

class Bedside {
  constructor(log, api, accessory, name, address, Transport) {
    this.address = address
    this.log = log
    this.Transport = Transport
    this.retry = 2000
    const serial = address.replaceAll(':', '')
    this.id = clientId(api.user.storagePath(), serial)
    const { Service, Characteristic: C, HapStatusError, HAPStatus } = api.hap
    accessory.updateDisplayName?.(name)
    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(C.Name, name)
      .setCharacteristic(C.Manufacturer, 'Yeelight')
      .setCharacteristic(C.Model, 'Bedside Lamp BLE')
      .setCharacteristic(C.SerialNumber, serial)
    const light = accessory.getService(Service.Lightbulb) ?? accessory.addService(Service.Lightbulb, name)
    light.setCharacteristic(C.Name, name)
    this.state = { ...initialState }
    this.fields = {}
    for (const key of Object.keys(this.state)) {
      this.fields[key] = light.getCharacteristic(C[key])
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
    const temperature = this.fields.ColorTemperature
    if (temperature.value < 154) temperature.updateValue(154)
    temperature.setProps({ minValue: 154, maxValue: 500 })
  }

  stop() {
    this.stopped = true
    clearTimeout(this.reconnect)
    this.disconnect()
  }

  connect() {
    if (this.stopped) return
    let link
    try {
      link = new this.Transport(
        bytes => { if (link === this.link) this.receive(bytes) },
        error => { if (link === this.link) this.disconnect(error) }
      )
    } catch (error) {
      return this.disconnect(error)
    }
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

module.exports = api => api.registerPlatform(platform, BedsidePlatform)
