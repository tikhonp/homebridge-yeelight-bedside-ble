# Yeelight Bedside BLE

[![verified-by-homebridge](https://img.shields.io/badge/_-verified-blueviolet?color=%23491F59&style=flat&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

Control the original Xiaomi Yeelight Bedside Lamp XMCTD01YL over Bluetooth. Power, brightness, color and white temperature work locally without Wi-Fi or a MiCloud account.

Use Homebridge 2 on Linux with BlueZ running, Bluetooth enabled and access to the system D-Bus.

1. Turn on the lamp and close the phone app. Run `bluetoothctl --timeout 15 scan le` on the Homebridge host. Copy the address next to `XMCTD_`.
2. In Homebridge UI, open **Plugins**, search for `homebridge-yeelight-bedside-ble` and click **Install**.
3. Open the plugin settings, add a lamp, enter its address and save. Restart Homebridge.
4. When the light pulses, press the smaller **Mode** button once. Homebridge remembers the pairing.

Upgrading from 0.1.0? Remove the old `YeelightBedsideBLE` entry from `accessories` and add the lamp in the plugin settings. Use the same address to keep the pairing. Apple Home may see a new lamp.

For manual setup, add this entry to `platforms` and replace the address.

```json
{
  "platform": "YeelightBedsideBLE",
  "lamps": [
    { "name": "Bedside Lamp", "address": "XX:XX:XX:XX:XX:XX" }
  ]
}
```
