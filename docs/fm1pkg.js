// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Leo Kuroshita (@kurogedelic), Hügelton Instruments
//
// FM-1 .fwsc packages in the browser: the package identity and the image the
// device reads during an update.

const BLOCKS = 20, BLK = 0x30, KEEP = 0x2F;

// the package identity ("FM-1_904"): one marker byte after each of the first 20 blocks
export function productOf(fwsc) {
  if (fwsc.length < BLOCKS * BLK) throw new Error("not an FM-1 package (too short)");
  let s = "";
  for (let i = 0; i < BLOCKS; i++) {
    const m = fwsc[i * BLK + KEEP];
    if (m !== 0x7D) s += String.fromCharCode((m - i - 1) & 0xFF);
  }
  return s;
}

// the image the device addresses during an update: the .fwsc without the 20 marker bytes
export function logicalImage(fwsc) {
  const out = new Uint8Array(fwsc.length - BLOCKS);
  for (let i = 0; i < BLOCKS; i++) out.set(fwsc.subarray(i * BLK, i * BLK + KEEP), i * KEEP);
  out.set(fwsc.subarray(BLOCKS * BLK), BLOCKS * KEEP);
  return out;
}

export async function sha256hex(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// (Re)FACE OFF changes, 2026-12-22. Accept only the verified BGK Station hardware file.
export const PRODUCT = "FM-1_900";
export const PACKAGE = "BGK-Station-0.0.24-BANKS-HARDWARE.fwsc";
const SHA256 = "21997e05e1d31987866fb165db8154cf94b9ace2c1edd02f4d00e499223f21f3";

export async function checkedImage(bytes) {
  if (bytes.length !== 610105 || productOf(bytes) !== PRODUCT || await sha256hex(bytes) !== SHA256) {
    throw new Error("Choose the original BGK Station 0.0.24 BANKS HARDWARE .fwsc file.");
  }
  const image = logicalImage(bytes);
  const mark = new TextEncoder().encode("FELUCCA-LOADER-1");
  if (!image.some((b, i) => b === mark[0] && mark.every((v, j) => v === image[i + j]))) {
    throw new Error("The hardware update loader is missing.");
  }
  return image;
}
