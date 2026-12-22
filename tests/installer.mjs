// SPDX-License-Identifier: GPL-3.0-only
// No hardware. A fake FM-1 drives real SysEx requests through the browser updater.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Updater, pack7, unpack7 } from "../docs/fm1ota.js";
import { PRODUCT, PACKAGE, productOf, checkedImage } from "../docs/fm1pkg.js";

const bytes = readFileSync(process.argv[2] || process.env.BGK_HARDWARE);
const image = await checkedImage(bytes);
const frame = (command, data) => [240, ...pack7([0,89,command,data.length,0,0,...data,
  ~data.reduce((a,b) => a+b,0) & 255]),247];

function midi(start = "FM-1_932", { reboot = PRODUCT, loader = "ota-FM-1_900", bad = false } = {}) {
  const access = { inputs: new Map(), outputs: new Map(), upgrades: [], replies: [] };
  function attach(id) {
    access.id = id;
    const loading = id.startsWith("ota-");
    const name = loading ? "Felucca Update" : "Clipper";
    const port = { name, state:"connected", async open() {}, async close() { this.closed = true; } };
    const input = { ...port };
    const ask = (addr,len) => input.onmidimessage({data:frame(48, [0,addr & 255,
      addr>>>8 & 255,addr>>>16 & 255,addr>>>24,len & 255,len>>>8,0])});
    const output = { ...port, send(data) {
      if (data[1] === 0 && data.length === 10) {
        input.onmidimessage({data:frame(17, [...Buffer.from(access.id.padEnd(27,"\0"))])});
      } else if (data[1] === 34 && data.length === 6) {
        access.upgrades.push(access.id);
        ask(loading ? 468 : 0,bad ? 513 : 512);
      } else {
        const msg = unpack7(data.slice(1,-1));
        access.replies.push(msg);
        if (msg[10] < 224) ask(loading ? 0xf0000000 : 0xe0000000,8);
        else attach(loading ? reboot : loader);
      }
    }};
    access.inputs.set(1,input);
    access.outputs.set(1,output);
  }
  attach(start);
  return access;
}

test("only the pinned hardware image is accepted", async () => {
  assert.equal(productOf(bytes), PRODUCT);
  assert.equal(image.length, bytes.length - 20);
  const damaged = bytes.slice().map((b,i) => i===2000 ? b^1 : b);
  await assert.rejects(checkedImage(damaged));
  await assert.rejects(checkedImage(bytes.subarray(0,603156)));
});

test("connection refuses missing, mismatched, stock-loader or ambiguous ports", async () => {
  const access = midi();
  access.inputs.set(2,access.inputs.get(1));
  await assert.rejects(new Updater(access).inspect(), {code:"multiple"});
  access.inputs.clear();
  await assert.rejects(new Updater(access).inspect(), {code:"notfound"});
  for (const [id,code] of [["FM-2_930","model"],["ota-FM-1_015","foreign"]]) {
    const foreign = midi(id);
    await assert.rejects(new Updater(foreign).inspect(),{code});
    assert.equal(foreign.upgrades.length,0);
  }
});

test("identity and port are both rechecked before upgrading", async () => {
  const access = midi(), updater = new Updater(access), target = await updater.inspect();
  access.id = "FM-1_931";
  await assert.rejects(updater.install(target,image,()=>{}),{code:"changed"});
  access.id = target.id;
  access.inputs.set(1,{...target.input});
  await assert.rejects(updater.install(target,image,()=>{}),{code:"changed"});
  assert.deepEqual(access.upgrades,[]);
});

test("transfer, recovery and rejection cases with simulated time", async t => {
  // Requests are synchronous in the fake device. Only the USB settling delays need skipping.
  t.mock.method(globalThis, "setTimeout", callback => { queueMicrotask(callback); });
  for (const resume of [false,true]) {
    const access = midi(resume ? "ota-FM-1_900" : "FM-1_932");
    const updater = new Updater(access), target = await updater.inspect();
    assert.equal(target.resume,resume);
    assert.deepEqual(access.upgrades,[]);
    const stages = new Set();
    assert.equal(await updater.install(target,image,s=>stages.add(s)),PRODUCT);
    assert.deepEqual([...stages], resume ? ["write","reboot"] : ["prepare","loader","write","reboot"]);
    assert.deepEqual(access.upgrades,resume ? ["ota-FM-1_900"] : ["FM-1_932","ota-FM-1_900"]);
    updater.release();
    assert.equal(target.input.closed, true);
    assert.equal(target.output.closed, true);
    for (const msg of access.replies) {
      assert.equal(msg.slice(6).reduce((a,b)=>a+b,0) & 255,255);
      const offset = Buffer.from(msg).readUInt32LE(7);
      if (offset < image.length) assert.deepEqual(msg.slice(14,-1),Array.from(image.slice(offset,offset+512)));
      else assert.equal(Buffer.from(msg.slice(14,-1)).toString(),"success\0");
    }
  }
  for (const [options,code] of [[{bad:true},"badreq"],[{loader:"ota-FM-1_015"},"foreign"],[{reboot:"FM-1_930"},"mismatch"]]) {
    const access = midi("FM-1_932",options), updater = new Updater(access);
    await assert.rejects(updater.install(await updater.inspect(),image,()=>{}),{code});
    if (code !== "mismatch") assert.equal(access.upgrades.length,1);
  }
});
