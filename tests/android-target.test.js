import assert from 'node:assert/strict'
import test from 'node:test'
import { mobileTarget } from './live/mobile/native.js'

test('the mobile runner addresses only the selected ready Android phone or emulator', async () => {
  const devices = 'List of devices attached\nUSB123\tdevice\nemulator-5554\tdevice\nUSB12\tunauthorized\nUSB1\toffline'
  const architectures = new Map([['USB123', 'arm64-v8a'], ['emulator-5554', 'x86_64']])
  async function run(bin, args) {
    assert.equal(bin, 'adb')
    if (args.length === 1 && args[0] === 'devices') return devices
    const [option, serial, ...command] = args
    assert.equal(option, '-s')
    assert.ok(architectures.has(serial), 'Only a connected, authorized device may be queried')
    if (command.join(' ') === 'shell getprop sys.boot_completed') return '1'
    assert.deepEqual(command, ['shell', 'getprop', 'ro.product.cpu.abi'])
    return architectures.get(serial)
  }
  for (const [serial, abi] of architectures) {
    const target = await mobileTarget('android', serial, run)
    assert.equal(target.id, serial)
    assert.equal(target.abi, abi)
  }
  for (const id of ['USB12', 'USB1', 'absent']) {
    await assert.rejects(mobileTarget('android', id, run), /listed as “device”/)
  }
})
