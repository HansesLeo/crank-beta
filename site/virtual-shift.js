import {
  BLUETOOTH_UNAVAILABLE, CONTROL_NOT_PERMITTED, REQUEST_CONTROL, connectTrainer, demoTrainer, setResistance
} from "./trainer.js?v=5";

const MAX_GEARS = 12;
const CONTROL_MESSAGE = "Trainer control is unavailable. Leave the other app connected for power and cadence only.";
const READY_MESSAGE = "Stay in one physical gear and shift here.";

export function createVirtualShift(onBusyChange) {
  const connectButton = document.getElementById("shift-connect");
  const demoButton = document.getElementById("shift-demo");
  const down = document.getElementById("downshift");
  const up = document.getElementById("upshift");
  const gearDisplay = document.getElementById("virtual-gear");
  const resistanceDisplay = document.getElementById("shift-resistance");
  const status = document.getElementById("shift-status");
  const pairing = document.getElementById("shift-pairing");
  let connection = null;
  let gears = [];
  let confirmedGear = null;
  let requestedGear = null;
  let controlled = false;
  let changingConnection = false;
  let shifting = false;

  function render() {
    const connected = Boolean(connection?.connected);
    connectButton.textContent = connected ? "Disconnect" : "Connect trainer";
    connectButton.disabled = changingConnection || shifting;
    demoButton.hidden = connected;
    demoButton.disabled = changingConnection;
    down.disabled = !connected || changingConnection || requestedGear === 1;
    up.disabled = !connected || changingConnection || requestedGear === gears.length;
    gearDisplay.textContent = confirmedGear ?? "—";
    resistanceDisplay.textContent = confirmedGear === null ? "—" : gears[confirmedGear - 1] / 10;
    pairing.hidden = confirmedGear !== null || Boolean(connection?.demo);
    onBusyChange(changingConnection || shifting);
  }

  function forgetConnection() {
    const previous = connection;
    connection = null;
    gears = [];
    confirmedGear = requestedGear = null;
    controlled = false;
    previous?.disconnect();
    render();
  }

  function handleDisconnect(disconnected) {
    if (connection !== disconnected) return;
    forgetConnection();
    status.textContent = "Trainer disconnected.";
  }

  function handleControlLost(trainer) {
    if (connection !== trainer) return;
    controlled = false;
    confirmedGear = requestedGear = null;
    status.textContent = CONTROL_MESSAGE;
    render();
  }

  function useConnection(trainer) {
    const { minimum, maximum, increment } = trainer.resistanceRange;
    const steps = Math.floor((maximum - minimum) / increment);
    const count = Math.min(steps + 1, MAX_GEARS);
    gears = Array.from({ length: count }, (_, index) =>
      minimum + Math.round(index * steps / (count - 1)) * increment
    );
    connection = trainer;
    status.textContent = trainer.demo ? "Demo mode." : `Connected to ${trainer.name}. Shift to take control.`;
  }

  async function close() {
    if (!connection) return;
    changingConnection = true;
    render();
    let message = "Trainer disconnected.";
    try {
      if (connection.connected && controlled && confirmedGear !== 1) await setResistance(connection, gears[0]);
    } catch (error) {
      if (error.result !== CONTROL_NOT_PERMITTED) message = "Disconnected. The trainer did not confirm gear 1.";
    } finally {
      changingConnection = false;
      forgetConnection();
      status.textContent = message;
    }
  }

  async function connect() {
    if (changingConnection || shifting) return;
    if (connection?.connected) {
      await close();
      return;
    }
    changingConnection = true;
    status.textContent = "Select your trainer in Chrome's Bluetooth picker.";
    render();
    try {
      const trainer = await connectTrainer(null, handleDisconnect, { resistance: true, onControlLost: handleControlLost });
      useConnection(trainer);
    } catch (error) {
      status.textContent = error.name === "NotFoundError" ? "No trainer selected. Wake your trainer and try again." : error.message;
    } finally {
      changingConnection = false;
      render();
    }
  }

  async function shift(direction) {
    const current = connection;
    if (!current?.connected || changingConnection) return;
    const base = requestedGear ?? confirmedGear ?? 1;
    requestedGear = Math.max(1, Math.min(gears.length, base + direction));
    if (shifting) {
      render();
      return;
    }
    shifting = true;
    status.textContent = current.demo ? "Demo mode." : "Shifting…";
    render();
    try {
      if (!controlled) {
        await current.command(REQUEST_CONTROL);
        if (connection !== current || requestedGear === null) return;
        controlled = true;
      }
      while (connection === current && controlled && requestedGear !== confirmedGear) {
        const nextGear = requestedGear;
        await setResistance(current, gears[nextGear - 1]);
        if (connection !== current || !controlled) return;
        confirmedGear = nextGear;
        render();
      }
      status.textContent = current.demo ? "Demo mode." : `Connected to ${current.name}.`;
    } catch (error) {
      if (connection === current) {
        controlled = false;
        confirmedGear = requestedGear = null;
        status.textContent = error.result === CONTROL_NOT_PERMITTED ? CONTROL_MESSAGE : error.message;
      }
    } finally {
      shifting = false;
      render();
    }
  }

  connectButton.addEventListener("click", connect);
  demoButton.addEventListener("click", () => {
    const trainer = demoTrainer(() => {});
    trainer.resistanceRange = { minimum: 0, maximum: 100, increment: 1 };
    useConnection(trainer);
    render();
  });
  down.addEventListener("click", () => { void shift(-1); });
  up.addEventListener("click", () => { void shift(1); });
  if (!navigator.bluetooth?.requestDevice) status.textContent = BLUETOOTH_UNAVAILABLE;
  render();
  return {
    close,
    disconnect: forgetConnection,
    show() {
      status.textContent = navigator.bluetooth?.requestDevice ? READY_MESSAGE : BLUETOOTH_UNAVAILABLE;
    }
  };
}
