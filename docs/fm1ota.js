// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Leo Kuroshita (@kurogedelic), Hügelton Instruments
//
// The FM-1 USB-MIDI update protocol (M-UPGRADE compatible) over WebMIDI.
// Step 1: the running firmware reads parts of the package and stages the update
// loader. Step 2: the loader reads the whole image and writes it. In both steps
// the device sends cmd 0x30 read requests on the logical image and we answer.

const HS_QUERY = [0xF0, 0x00, 0x32, 0x45, 0x00, 0x00, 0x00, 0x40, 0x7F, 0xF7];
const UPGRADE = [0xF0, 0x22, 0x24, 0x35, 0x7F, 0xF7];
const MAXDATA = 512;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// (Re)FACE OFF changes, 2026-12-22. Require one unambiguous pair of FM-1
// ports. Never send the update command to an unrecognized loader.
import { PRODUCT } from "./fm1pkg.js";
const FM1_PORT = /fm-1|felucca|sloop|clipper|kayo|reface|face off|\bota\b|composite|sinco|usb[ -]?midi/i;
const isLoader = id => /^ota-FM-1_9\d\d$/.test(id.text);
const fail = (code, message) => Object.assign(new Error(message), { code });

function compatible(id) {
  if (isLoader(id)) return;
  if (/^ota-/i.test(id.model)) {
    throw fail("foreign", "Another updater is active. Finish that update with its original installer first.");
  }
  if (!/^FM-1_\d{3}$/.test(id.text)) throw fail("model", "The connected device did not identify as an FM-1.");
}

export function pack7(data) {
  const out = []; let acc = 0, nb = 0;
  for (const b of data) {
    acc |= b << nb; nb += 8;
    while (nb >= 7) { out.push(acc & 0x7F); acc >>>= 7; nb -= 7; }
  }
  if (nb) out.push(acc & 0x7F);
  return out;
}

export function unpack7(s) {
  const out = []; let acc = 0, nb = 0;
  for (const b of s) {
    acc |= (b & 0x7F) << nb; nb += 7;
    while (nb >= 8) { out.push(acc & 0xFF); acc >>>= 8; nb -= 8; }
  }
  return out;
}

function response(addr, data, fl = 0) {
  const len = data.length;
  const body = [0x00, 0x59, 0x30, (len + 8) & 0xFF, ((len + 8) >> 8) & 0xFF, 0, fl,
    addr & 0xFF, (addr >>> 8) & 0xFF, (addr >>> 16) & 0xFF, (addr >>> 24) & 0xFF,
    len & 0xFF, (len >> 8) & 0xFF, 0, ...data];
  let s = 0;
  for (let i = 6; i < body.length; i++) s += body[i];
  body.push(~s & 0xFF);
  return [0xF0, ...pack7(body), 0xF7];
}

function parseRequest(pkt) {
  if (pkt[0] !== 0xF0 || pkt[pkt.length - 1] !== 0xF7) return null;
  const u = unpack7(pkt.slice(1, -1));
  if (u.length !== 15 || u[0] !== 0 || u[1] !== 0x59 || u[2] !== 0x30) return null;
  let s = 0;
  for (let i = 6; i < 14; i++) s += u[i];
  if ((~s & 0xFF) !== u[14]) return null;
  return { fl: u[6], addr: (u[7] | (u[8] << 8) | (u[9] << 16) | (u[10] << 24)) >>> 0, len: u[11] | (u[12] << 8) | (u[13] << 16) };
}

function parseIdentity(pkt) {
  if (pkt[0] !== 0xF0 || pkt.at(-1) !== 0xF7) return null;
  const d = unpack7(pkt.slice(1, -1));
  if (d.length !== 34 || d[0] !== 0 || d[1] !== 0x59 || d[2] !== 0x11) return null;
  const sum = d.slice(6).reduce((a,b) => a+b, 0);
  if (d[3] !== 27 || d[4] || d[5] || (sum & 255) !== 255) return null;
  const txt = String.fromCharCode(...d.slice(6, 33)).replace(/\0+$/, "");
  const m = /^([^_]+)_(\d+)$/.exec(txt);
  return m ? { text: txt, model: m[1], version: parseInt(m[2], 10) } : null;
}

// one MIDI in/out pair with a SysEx queue
class Link {
  constructor(input, output) {
    this.input = input; this.output = output; this.q = []; this.waiter = null;
    input.onmidimessage = (ev) => {
      if (ev.data[0] !== 0xF0) return;
      this.q.push(Array.from(ev.data));
      if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
    };
  }
  get lost() { return this.input.state === "disconnected" || this.output.state === "disconnected"; }
  // false when the port is gone (unplugged): WebMIDI throws on a disconnected output
  send(bytes) {
    try { this.output.send(bytes); return true; } catch (_) { return false; }
  }
  drain() { this.q.length = 0; }
  async read(ms) {
    if (!this.q.length) {
      let tm;
      await Promise.race([new Promise((r) => { this.waiter = r; }), new Promise((r) => { tm = setTimeout(r, ms); })]);
      clearTimeout(tm);
      this.waiter = null;
    }
    return this.q.shift() || null;
  }
  close() { this.input.onmidimessage = null; }
}

async function handshake(link, tries = 3) {
  link.drain();
  for (let t = 0; t < tries; t++) {
    if (!link.send(HS_QUERY)) return null;
    const end = Date.now() + 1000;
    while (Date.now() < end) {
      const p = await link.read(end - Date.now());
      if (!p) break;
      const id = parseIdentity(p);
      if (id) return id;
    }
  }
  return null;
}


function candidates(ports) {
  return [...ports.values()].filter(p => p.state === "connected" && FM1_PORT.test(p.name));
}

export class Updater {
  constructor(access) {
    this.access = access;
    this.opened = new Set();
  }

  // Leave the two ports open between handshakes, but release them to the DAW
  // on cancel, completion or failure. Do not close unrelated ports.
  release() {
    for (const port of this.opened) port.close().catch(() => {});
    this.opened.clear();
  }

  pair() {
    const inputs = candidates(this.access.inputs), outputs = candidates(this.access.outputs);
    if (inputs.length > 1 || outputs.length > 1) {
      throw fail("multiple", "Several MIDI ports could be the FM-1. Leave just one FM-1 connected and try again.");
    }
    if (inputs.length && outputs.length) return new Link(inputs[0], outputs[0]);
    return null;
  }

  async find() {
    const link = this.pair();
    if (!link) return null;
    try {
      this.opened.add(link.input);
      this.opened.add(link.output);
      await Promise.all([link.input.open(), link.output.open()]);
      const id = await handshake(link, 2);
      if (id) return { link, id };
    } catch (error) {
      link.close();
      if (!link.lost) throw fail("busy", "Could not open the MIDI ports. Close other music apps and try again.");
    }
    link.close();
    return null;
  }

  async inspect() {
    const dev = await this.find();
    if (!dev) throw fail("notfound", "No FM-1 answered. Check power and the USB data cable, then close other MIDI apps and try again.");
    dev.link.close();
    compatible(dev.id);
    return { input: dev.link.input, output: dev.link.output, id: dev.id.text, resume: isLoader(dev.id) };
  }

  // Both transitions cause USB re-enumeration, sometimes with overlapping ports.
  async waitFor(loader) {
    const end = Date.now() + 60000;
    while (Date.now() < end) {
      await sleep(1000);
      let dev;
      try { dev = await this.find(); }
      catch (e) {
        if (e.code === "multiple" || e.code === "busy") continue;
        throw e;
      }
      if (!dev) continue;
      try { compatible(dev.id); } catch (error) { dev.link.close(); throw error; }
      if (isLoader(dev.id) === loader) return dev;
      dev.link.close();
    }
    throw fail("timeout", loader
      ? "The update loader did not appear. Check the USB connection and reconnect to look for a resumable update."
      : "The write finished, but the reboot could not be verified. Check the screen and reconnect to read the installed ID.");
  }

  // serve read requests until the device asks for one of the finish addresses; stops early
  // when the port disappears (lost: true) instead of waiting out idleMs
  async serve(link, image, finishAddr, idleMs, onProgress) {
    let served = 0, last = Date.now();
    for (;;) {
      const pkt = await link.read(1000);
      if (!pkt) {
        if (link.lost) return { served, finished: false, lost: true };
        if (Date.now() - last > idleMs) return { served, finished: false };
        continue;
      }
      const r = parseRequest(pkt);
      if (!r) continue;
      last = Date.now();
      if (r.addr === 0xE0000000 || r.addr === 0xF0000000) {
        if (!link.send(response(r.addr, [...new TextEncoder().encode("success"), 0]))) {
          return { served, finished: false, lost: true };
        }
        if (r.addr === finishAddr) return { served, finished: true };
        continue;
      }
      if (r.len > MAXDATA || r.addr + r.len > image.length) throw fail("badreq", "The FM-1 requested data outside the firmware file. Transfer stopped.");
      await sleep(10);
      if (!link.send(response(r.addr, Array.from(image.subarray(r.addr, r.addr + r.len)), r.fl))) {
        return { served, finished: false, lost: true };
      }
      served++;
      if (onProgress) onProgress(served, r.addr);
    }
  }


  async transfer(dev, image, step) {
    const writing = isLoader(dev.id);
    const phase = writing ? "write" : "prepare";
    try {
      compatible(dev.id);
      step(phase, 0);
      if (!dev.link.send(UPGRADE)) throw fail("lost", "Lost the MIDI connection before transfer.");
      await sleep(2000);
      const result = await this.serve(dev.link, image, writing ? 0xF0000000 : 0xE0000000,
        writing ? 180000 : 8000, n => step(phase, n));
      if (!result.finished) {
        throw fail("stopped", "Transfer interrupted. Keep the FM-1 powered and reconnect to check its update mode.");
      }
    } finally { dev.link.close(); }
  }

  async install(expected, image, step) {
    const dev = await this.find();
    if (!dev || dev.id.text !== expected.id || dev.link.input !== expected.input || dev.link.output !== expected.output) {
      dev?.link.close();
      throw fail("changed", "The device changed. Connect again to confirm the FM-1.");
    }
    await this.transfer(dev, image, step);
    if (!isLoader(dev.id)) {
      step("loader");
      await sleep(3000);
      const loader = await this.waitFor(true);
      await this.transfer(loader, image, step);
    }
    step("reboot");
    await sleep(3000);
    const back = await this.waitFor(false);
    back.link.close();
    if (back.id.text !== PRODUCT) {
      throw fail("mismatch", "Restarted with " + back.id.text + ". Expected " + PRODUCT + ". Installation could not be confirmed.");
    }
    return back.id.text;
  }
}
