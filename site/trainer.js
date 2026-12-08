// Bluetooth Fitness Machine Service (FTMS) and its Indoor Bike Data format.
const FTMS = 0x1826;
const BIKE_DATA = 0x2ad2;
const FEATURE = 0x2acc;
const CONTROL = 0x2ad9;
const MACHINE_STATUS = 0x2ada;
const RESISTANCE_RANGE = 0x2ad6;
const SET_TARGET_RESISTANCE = 0x04;
const CONTROL_PERMISSION_LOST = 0xff;
const INVALID_PARAMETER = 0x03;
export const REQUEST_CONTROL = 0x00;
export const CONTROL_NOT_PERMITTED = 0x05;
export const SET_TARGET_POWER = 0x05;
export const START = 0x07;
export const STOP_OR_PAUSE = 0x08;
export const STOP = 0x01;
export const PAUSE = 0x02;
export const BLUETOOTH_UNAVAILABLE = "Trainer pairing requires Web Bluetooth. Try demo or use Chrome on a computer or Android.";

export function decodeBikeData(data) {
  const flags = data.getUint16(0, true);
  let offset = 2;
  const sample = {};
  if (!(flags & 1)) {
    sample.speed = data.getUint16(offset, true) / 100;
    offset += 2;
  }
  if (flags & (1 << 1)) offset += 2;
  if (flags & (1 << 2)) {
    sample.cadence = data.getUint16(offset, true) / 2;
    offset += 2;
  }
  if (flags & (1 << 3)) offset += 2;
  if (flags & (1 << 4)) offset += 3;
  if (flags & (1 << 5)) offset += 1;
  if (flags & (1 << 6)) sample.power = data.getInt16(offset, true);
  return sample;
}

class BluetoothTrainer {
  constructor(device, control) {
    this.device = device;
    this.control = control;
    this.name = device.name || "Bluetooth trainer";
    this.pending = null;
  }

  get connected() {
    return this.device.gatt.connected;
  }

  disconnect() {
    this.device.gatt.disconnect();
  }

  receiveReply(data) {
    if (!this.pending || data.byteLength < 3 || data.getUint8(0) !== 0x80) return;
    if (data.getUint8(1) !== this.pending.opcode) return;
    const result = data.getUint8(2);
    if (result === 0x01) {
      this.pending.resolve();
    } else {
      const error = new Error(`Trainer rejected command 0x${this.pending.opcode.toString(16)} (result ${result}).`);
      error.result = result;
      this.pending.reject(error);
    }
  }

  async command(opcode, parameters = []) {
    if (!this.connected) throw new Error("Trainer disconnected.");
    if (this.pending) throw new Error("Another trainer command is still running.");
    let timeout;
    const reply = new Promise((resolve, reject) => {
      this.pending = { opcode, resolve, reject };
      timeout = setTimeout(() => reject(new Error("The trainer did not confirm the command.")), 5000);
    });
    try {
      // A successful GATT write only confirms delivery. FTMS sends a separate result.
      await Promise.all([
        this.control.writeValueWithResponse(Uint8Array.of(opcode, ...parameters)),
        reply
      ]);
    } finally {
      clearTimeout(timeout);
      this.pending = null;
    }
  }
}

export async function connectTrainer(onSample, onDisconnected, { resistance = false, onControlLost } = {}) {
  if (!navigator.bluetooth?.requestDevice) {
    throw new Error(BLUETOOTH_UNAVAILABLE);
  }
  const device = await navigator.bluetooth.requestDevice({
    filters: [
      { services: [FTMS] },
      ...["KICKR", "Tacx", "Elite", "DIRETO", "SUITO", "JetBlack", "Saris", "Magene"].map(
        namePrefix => ({ namePrefix })
      )
    ],
    optionalServices: [FTMS]
  });

  const removeListeners = [];
  function listen(characteristic, handler) {
    characteristic.addEventListener("characteristicvaluechanged", handler);
    removeListeners.push(() => characteristic.removeEventListener("characteristicvaluechanged", handler));
  }
  function clearListeners() {
    for (const remove of removeListeners) remove();
  }

  try {
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(FTMS);
    const characteristics = await service.getCharacteristics();
    const lookup = id => characteristics.find(characteristic =>
      characteristic.uuid === BluetoothUUID.getCharacteristic(id)
    );
    const data = lookup(BIKE_DATA);
    const control = lookup(CONTROL);
    if (onSample && !data) throw new Error("This device does not provide FTMS Indoor Bike Data.");
    if (!control?.properties.write || !control.properties.indicate) {
      throw new Error("This trainer does not expose the FTMS control point.");
    }
    const features = lookup(FEATURE);
    if (features?.properties.read) {
      const value = await features.readValue().catch(() => null);
      const targetBit = resistance ? 2 : 3;
      if (value?.byteLength >= 8 && !(value.getUint32(4, true) & (1 << targetBit))) {
        const target = resistance ? "resistance" : "power";
        throw new Error(`This trainer reports that target ${target} control is unavailable.`);
      }
    }

    const trainer = new BluetoothTrainer(device, control);
    if (resistance) {
      const value = await lookup(RESISTANCE_RANGE)?.readValue();
      trainer.resistanceRange = readResistanceRange(value);
    }
    listen(control, event => trainer.receiveReply(event.target.value));
    await control.startNotifications();
    if (onSample) {
      listen(data, event => {
        try {
          onSample(decodeBikeData(event.target.value));
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
        }
      });
      await data.startNotifications();
    }
    const status = lookup(MACHINE_STATUS);
    if (onControlLost && status?.properties.notify) {
      listen(status, event => {
        const value = event.target.value;
        if (value.byteLength && value.getUint8(0) === CONTROL_PERMISSION_LOST) {
          const error = new Error("Trainer control was lost.");
          error.result = CONTROL_NOT_PERMITTED;
          trainer.pending?.reject(error);
          onControlLost(trainer);
        }
      });
      await status.startNotifications().catch(() => {});
    }
    if (!trainer.connected) throw new Error("Trainer disconnected during setup.");
    device.addEventListener("gattserverdisconnected", () => {
      clearListeners();
      trainer.pending?.reject(new Error("Trainer disconnected."));
      onDisconnected(trainer);
    }, { once: true });
    return trainer;
  } catch (error) {
    clearListeners();
    device.gatt.disconnect();
    throw error;
  }
}

function readResistanceRange(value) {
  if (value?.byteLength >= 6) {
    // The FTMS range and control point use integer values in tenths of a resistance level.
    const minimum = value.getInt16(0, true);
    const maximum = value.getInt16(2, true);
    const increment = value.getUint16(4, true);
    if (increment && maximum - minimum >= increment) return { minimum, maximum, increment };
  }
  throw new Error("This trainer did not provide an adjustable FTMS resistance range.");
}

export function demoTrainer(onSample) {
  let target = 0;
  let active = false;
  const timer = setInterval(() => {
    const wave = Math.sin(performance.now() / 1600);
    onSample({
      power: active ? Math.max(0, target + wave * 7) : 0,
      cadence: active ? 90 + wave * 3 : 0
    });
  }, 250);
  return {
    name: "Demo trainer",
    connected: true,
    demo: true,
    disconnect() {
      clearInterval(timer);
      this.connected = false;
    },
    async command(opcode, data = []) {
      if (!this.connected) throw new Error("Demo trainer disconnected.");
      if (opcode === START) active = true;
      if (opcode === STOP_OR_PAUSE) active = false;
      if (opcode === SET_TARGET_POWER) target = data[0] + (data[1] << 8);
    }
  };
}

export function setPower(trainer, watts) {
  return trainer.command(SET_TARGET_POWER, [watts & 0xff, watts >> 8]);
}

export async function setResistance(trainer, level) {
  const low = level & 0xff;
  if (trainer.singleByteResistance) return trainer.command(SET_TARGET_RESISTANCE, [low]);
  try {
    await trainer.command(SET_TARGET_RESISTANCE, [low, (level >> 8) & 0xff]);
  } catch (error) {
    const { minimum, maximum } = trainer.resistanceRange;
    // Older FTMS implementations use one byte. Retry only after an explicit parameter rejection.
    if (error.result !== INVALID_PARAMETER || minimum < 0 || maximum > 255) throw error;
    await trainer.command(SET_TARGET_RESISTANCE, [low]);
    trainer.singleByteResistance = true;
  }
}
