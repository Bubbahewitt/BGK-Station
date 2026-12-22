// SPDX-License-Identifier: GPL-3.0-only
import { releases, PRODUCT, checkedImage } from "./fm1pkg.js";
import { Updater } from "./fm1ota.js";

const byId = id => document.getElementById(id);
const connect = byId("connect"), install = byId("install"), cancel = byId("cancel");
const panel = byId("panel"), progress = byId("meter");
const warning = byId("detail").textContent;
const keepOpen = "Keep the FM-1 powered and connected. Leave this tab open until the reboot is verified.";
let access, updater, device, image, writing = false;

const pads = document.querySelectorAll(".pads button");
const version = byId("version");
const file = byId("file");
let lastBoot = -Infinity;
pads.forEach(pad => pad.addEventListener("click", () => {
  const boot = pad.dataset.image === "bgk-boot";
  const now = performance.now();
  const station = boot && now - lastBoot < 450;
  lastBoot = boot && !station ? now : -Infinity;
  const screen = byId("screen");
  pads.forEach(other => other.setAttribute("aria-pressed", String(other === pad)));
  screen.classList.toggle("station", station);
  screen.style.backgroundImage = 'url("images/' + (station ? "station" : pad.dataset.image) + '.png")';
  screen.setAttribute("aria-label", station ? "STATION!!!" : pad.dataset.name);
  byId("caption").textContent = station ? "STATION!!!" : pad.dataset.name + " · FM-1 preview";
}));

function display(state, status, detail) {
  panel.dataset.state = state;
  byId("status").textContent = status;
  byId("detail").textContent = detail;
  progress.hidden = !writing;
  connect.hidden = !["idle", "error"].includes(state);
  version.disabled = file.disabled = !["idle", "error", "done"].includes(state);
  connect.disabled = connect.hidden || !image;
  connect.textContent = state === "error" ? "Connect again" : "Connect FM-1";
  install.hidden = cancel.hidden = state !== "ready";
}

function reset() {
  if (access) access.onstatechange = null;
  updater?.release();
  device = updater = access = null;
  writing = false;
}

function failed(error) {
  const denied = ["NotAllowedError", "SecurityError"].includes(error.name);
  const title = writing ? "Install unconfirmed" : "Connection stopped";
  reset();
  display("error", denied ? "MIDI access blocked" : title, denied
    ? "Allow MIDI and system exclusive messages in Chrome’s site settings. Then try again."
    : error.message);
  connect.focus({ preventScroll: true });
}

function checkPorts() {
  if (writing || !device) return;
  if (device.input.state !== "connected" || device.output.state !== "connected") {
    failed(new Error("The FM-1 disconnected. Check your USB cable and connect again."));
  }
}

async function verify(selected) {
  image = null;
  const release = releases[version.value];
  byId("edition").textContent = "v" + version.value;
  byId("rollback").hidden = version.value !== "0.0.23";
  display("busy", "Checking firmware", "Verifying " + release.file);
  try {
    let source = selected;
    if (!source) {
      source = await fetch("./firmware/" + release.file, {
        mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(30000)
      });
      if (!source.ok) throw new Error("Firmware unavailable");
    }
    image = await checkedImage(new Uint8Array(await source.arrayBuffer()), version.value);
    byId("manual").hidden = true;
    display("idle", version.value + " verified", warning);
  } catch {
    byId("manual").hidden = false;
    file.value = "";
    display("error", "Firmware unavailable", "Retry by reloading or select " + release.file);
  }
}

version.addEventListener("change", () => verify());
file.addEventListener("change", () => verify(file.files[0]));

connect.addEventListener("click", async () => {
  if (connect.disabled) return;
  display("busy", "Requesting MIDI access", "Allow Chrome to use MIDI devices and system exclusive messages.");
  try {
    access = await navigator.requestMIDIAccess({ sysex: true });
    updater = new Updater(access);
    display("busy", "Checking FM-1", "Looking for one compatible device over USB MIDI.");
    const found = await updater.inspect();
    device = found;
    access.onstatechange = checkPorts;
    const action = device.resume ? "Resume" : "Install";
    install.textContent = action + " " + version.value;
    display("ready", device.id + " · File verified",
      (device.resume ? "Compatible update mode detected. " :
       device.id === PRODUCT ? "This FM-1 already reports the target ID. " : "") +
      "This will replace the current firmware. " + warning);
    checkPorts();
    if (device) cancel.focus({ preventScroll: true });
  } catch (error) { failed(error); }
});

cancel.addEventListener("click", () => {
  reset();
  display("idle", "Disconnected", warning);
  connect.focus({ preventScroll: true });
});

function step(phase, reads) {
  // Approximate by the typical read count. Reserve the last step for the reboot ID.
  if (phase === "write" && reads > 0) {
    progress.value = Math.min(94, 15 + Math.floor(79 * reads / 1179));
    return;
  }
  if (phase === "prepare" && reads > 0) {
    progress.value = Math.min(10, 2 + Math.floor(8 * reads / 74));
    return;
  }
  const stages = {
    prepare: [2, "Preparing update"],
    loader: [12, "Waiting for update mode"],
    write: [15, "Writing firmware"],
    reboot: [96, "Checking reboot"]
  };
  const [value, label] = stages[phase];
  progress.value = value;
  display("busy", label, keepOpen);
}

install.addEventListener("click", async () => {
  if (!device || !image || writing) return;
  writing = true;
  progress.value = 0;
  display("busy", "Rechecking FM-1", keepOpen);
  try {
    const id = await updater.install(device, image, step);
    reset();
    display("done", "Restarted · " + id, "Check the synth screen for BGK Station " + version.value + ". Several builds share this device ID.");
  } catch (error) { failed(error); }
});

window.addEventListener("beforeunload", event => {
  if (writing) {
    event.preventDefault();
    event.returnValue = true;
  }
});

if (!isSecureContext || !navigator.requestMIDIAccess || !crypto.subtle || location.protocol === "file:") {
  version.disabled = true;
  display("unsupported", "Web MIDI unavailable", "Open the published installer in desktop Chrome over HTTPS. You can still preview the screens.");
} else {
  verify();
}
