const { setTimeout: sleep } = require('node:timers/promises')
const { systemBus, Message, MessageType } = require('@jellybrick/dbus-next')

const adapter = 'org.bluez.Adapter1'
const device = 'org.bluez.Device1'
const characteristic = 'org.bluez.GattCharacteristic1'
const serviceId = '8e2f0cbd-1a66-4b53-ace6-b494e25f87bd'
const controlId = 'aa7d3f34-2d4f-41e0-807f-52fbf8cf7443'
const notifyId = '8f65073d-9f57-4aaa-afea-397d19d5bbeb'

class BlueZ {
  constructor(onData, onLost) {
    this.bus = systemBus()
    this.bus.on('error', onLost)
    this.bus.on('message', msg => {
      if (msg.type !== MessageType.SIGNAL || msg.member !== 'PropertiesChanged') return
      const [iface, props] = msg.body
      if (msg.path === this.device && iface === device &&
          (props.Connected?.value === false || props.ServicesResolved?.value === false)) {
        onLost(new Error('Lamp disconnected'))
      }
      if (msg.path === this.notify && iface === characteristic && props.Value) {
        onData(Buffer.from(props.Value.value))
      }
    })
  }

  async call(path, iface, member, signature = '', body = [], destination = 'org.bluez') {
    if (this.closed) throw new Error('Bluetooth session closed')
    const reply = await this.bus.call(new Message({ destination, path, interface: iface, member, signature, body }))
    return reply.body[0]
  }

  objects() {
    return this.call('/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects')
  }

  async open(address) {
    let tree = await this.objects()
    const radio = Object.keys(tree).find(path => tree[path][adapter]?.Powered.value)
    if (!radio) throw new Error('No powered Bluetooth adapter. Check BlueZ and rfkill')
    const path = radio + '/dev_' + address.replaceAll(':', '_')
    if (!tree[path]?.[device]) {
      await this.call(radio, adapter, 'StartDiscovery')
      while (!tree[path]?.[device]) {
        await sleep(400)
        tree = await this.objects()
      }
      await this.call(radio, adapter, 'StopDiscovery')
    }

    const dbus = 'org.freedesktop.DBus'
    const match = "type='signal',sender='org.bluez',interface='org.freedesktop.DBus.Properties',path_namespace='" + path + "'"
    await this.call('/org/freedesktop/DBus', dbus, 'AddMatch', 's', [match], dbus)
    this.device = path
    this.bedside = tree[path][device].Name?.value.startsWith('XMCTD_')
    if (!tree[path][device].Connected.value) {
      this.ownsConnection = true
      await this.call(path, device, 'Connect')
    }
    tree = await this.objects()
    while (!tree[path]?.[device]?.ServicesResolved.value) {
      await sleep(250)
      tree = await this.objects()
    }

    const service = Object.keys(tree).find(key =>
      key.startsWith(path + '/') && tree[key]['org.bluez.GattService1']?.UUID.value === serviceId)
    const find = uuid => Object.keys(tree).find(key =>
      key.startsWith(service + '/') && tree[key][characteristic]?.UUID.value === uuid)
    this.control = find(controlId)
    this.notify = find(notifyId)
    if (!service || !this.control || !this.notify) throw new Error('Missing Yeelight Bedside BLE service or characteristics')
    this.bedside = true
    await this.call(this.notify, characteristic, 'StartNotify')
  }

  // A notification can arrive before BlueZ acknowledges the previous write.
  write(bytes) {
    this.pending = (this.pending || Promise.resolve()).then(async () => {
      let timeout
      try {
        await Promise.race([
          this.call(this.control, characteristic, 'WriteValue', 'aya{sv}', [bytes, {}]),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('BLE write timed out')), 2500)
          })
        ])
      } finally {
        clearTimeout(timeout)
      }
    })
    return this.pending
  }

  async close(failed) {
    // Reset a stuck lamp even if BlueZ was already connected when we started.
    const reset = this.ownsConnection || (failed && this.bedside)
    const pending = reset && this.call(this.device, device, 'Disconnect')
    this.closed = true
    if (pending) await Promise.race([pending.catch(() => {}), sleep(1000, null, { ref: false })])
    this.bus.disconnect()
  }
}

module.exports = BlueZ
