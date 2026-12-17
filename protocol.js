// Original XMCTD bedside protocol. See Marcocanc/node-mi-lamp and
// rytilahti/python-yeelightbt (structures.py) for the frame layouts.
function frame(opcode, ...data) {
  const bytes = Buffer.alloc(18)
  bytes.set([0x43, opcode, ...data])
  return bytes
}

function rgb(hue, saturation) {
  const h = hue / 60
  return [5, 3, 1].map(offset => {
    const k = (offset + h) % 6
    return Math.round(255 * (1 - saturation / 100 * Math.max(0, Math.min(k, 4 - k, 1))))
  })
}

function commands(change, state) {
  if (change.On === false || change.Brightness === 0) return [frame(0x40, 2)]

  const writes = []
  if (!state.On && (change.On || change.Brightness)) writes.push(frame(0x40, 1))
  if (change.ColorTemperature != null) {
    const kelvin = Math.round(1e6 / change.ColorTemperature)
    writes.push(frame(0x43, kelvin >> 8, kelvin & 255, change.Brightness ?? 0))
  } else if (change.Hue != null || change.Saturation != null) {
    const color = rgb(change.Hue ?? state.Hue, change.Saturation ?? state.Saturation)
    // Zero leaves the current brightness unchanged in both color modes.
    writes.push(frame(0x41, ...color, 0, change.Brightness ?? 0))
  } else if (change.Brightness) {
    writes.push(frame(0x42, change.Brightness))
  }
  return writes
}

function decodeState(bytes) {
  if (bytes.length !== 18 || bytes[0] !== 0x43 || bytes[1] !== 0x45) return
  const [, , power, mode, r, g, b, , Brightness] = bytes
  if (![1, 2].includes(power) || Brightness > 100) return
  const state = { On: power === 1, Brightness }
  if (mode === 1) {
    const max = Math.max(r, g, b)
    const delta = max - Math.min(r, g, b)
    if (delta) {
      const sector = max === r ? (g - b) / delta
        : max === g ? 2 + (b - r) / delta : 4 + (r - g) / delta
      state.Hue = Math.round(sector * 60 + 360) % 360
    }
    state.Saturation = max ? Math.round(delta * 100 / max) : 0
    state.ColorTemperature = 154
  } else if (mode === 2) {
    const kelvin = bytes.readUInt16BE(9)
    if (kelvin) state.ColorTemperature = Math.max(154, Math.min(500, Math.round(1e6 / kelvin)))
    state.Saturation = 0
  }
  return state
}

module.exports = { frame, commands, decodeState }
