/**
 * Zero-dependency QR Code SVG generator (Byte mode, ECC Level M, Versions 1-4).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecLen: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecLen; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) {
      res[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return res;
}

interface QrVersionSpec {
  version: number;
  size: number;
  dataBytes: number;
  eccBytesPerBlock: number;
  blocks: number;
  align: number[];
}

// ECC Level M specs for Versions 1..4
const VERSION_SPECS: QrVersionSpec[] = [
  { version: 1, size: 21, dataBytes: 16, eccBytesPerBlock: 10, blocks: 1, align: [] },
  { version: 2, size: 25, dataBytes: 28, eccBytesPerBlock: 16, blocks: 1, align: [6, 18] },
  { version: 3, size: 29, dataBytes: 44, eccBytesPerBlock: 26, blocks: 1, align: [6, 22] },
  { version: 4, size: 33, dataBytes: 64, eccBytesPerBlock: 18, blocks: 2, align: [6, 26] },
];

function chooseSpec(byteLen: number): QrVersionSpec {
  for (const spec of VERSION_SPECS) {
    // 4 bits mode + 8 bits len + 8*byteLen <= dataBytes*8
    if (12 + byteLen * 8 <= spec.dataBytes * 8) {
      return spec;
    }
  }
  throw new Error('QR payload too long for Versions 1-4');
}

function encodeCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }

  const maxBits = spec.dataBytes * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataBytes);
  for (let i = 0; i < bits.length / 8; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    data[i] = b;
  }

  let padIdx = 0;
  for (let i = bits.length / 8; i < spec.dataBytes; i++) {
    data[i] = padIdx % 2 === 0 ? 0xec : 0x11;
    padIdx++;
  }

  const blockSize = Math.floor(spec.dataBytes / spec.blocks);
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < spec.blocks; b++) {
    const slice = data.slice(offset, offset + blockSize);
    offset += blockSize;
    dataBlocks.push(slice);
    eccBlocks.push(rsComputeEcc(slice, spec.eccBytesPerBlock));
  }

  const out: number[] = [];
  for (let i = 0; i < blockSize; i++) {
    for (let b = 0; b < spec.blocks; b++) out.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.eccBytesPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) out.push(eccBlocks[b][i]);
  }
  return new Uint8Array(out);
}

function buildMatrix(codewords: Uint8Array, spec: QrVersionSpec): boolean[][] {
  const n = spec.size;
  const grid: Array<Array<boolean | null>> = Array.from({ length: n }, () => Array(n).fill(null));
  const reserved: boolean[][] = Array.from({ length: n }, () => Array(n).fill(false));

  const setFunc = (r: number, c: number, val: boolean) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      grid[r][c] = val;
      reserved[r][c] = true;
    }
  };

  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const inBorder = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isBlack =
          inBorder &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r, c, isBlack);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  if (spec.align.length >= 2) {
    const r0 = spec.align[1] - 2;
    const c0 = spec.align[1] - 2;
    for (let dr = 0; dr < 5; dr++) {
      for (let dc = 0; dc < 5; dc++) {
        const isBlack = dr === 0 || dr === 4 || dc === 0 || dc === 4 || (dr === 2 && dc === 2);
        setFunc(r0 + dr, c0 + dc, isBlack);
      }
    }
  }

  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  setFunc(n - 8, 8, true);

  // Reserve format info cells
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      reserved[8][i] = true;
      reserved[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][n - 1 - i] = true;
    reserved[n - 1 - i][8] = true;
  }

  // Place data bits in zig-zag
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < n; i++) {
      const r = upward ? n - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!reserved[r][c]) {
          const bit = bitIdx < totalBits ? ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1 : false;
          grid[r][c] = bit;
          bitIdx++;
        }
      }
    }
    upward = !upward;
  }

  const maskFn = (mask: number, r: number, c: number): boolean => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  };

  const formatBitsForMask = (mask: number): number => {
    const data5 = (0b00 << 3) | mask; // ECC Level M = 00
    let rem = data5 << 10;
    const poly = 0b10100110111;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= poly << (i - 10);
    }
    return ((data5 << 10) | rem) ^ 0b101010000010010;
  };

  const applyAndScore = (mask: number): { mat: boolean[][]; penalty: number } => {
    const mat: boolean[][] = Array.from({ length: n }, (_, r) =>
      Array.from({ length: n }, (__, c) => {
        const v = Boolean(grid[r][c]);
        return reserved[r][c] ? v : maskFn(mask, r, c) ? !v : v;
      }),
    );

    const fmt = formatBitsForMask(mask);
    for (let i = 0; i < 6; i++) mat[8][i] = ((fmt >>> (14 - i)) & 1) === 1;
    mat[8][7] = ((fmt >>> 8) & 1) === 1;
    mat[8][8] = ((fmt >>> 7) & 1) === 1;
    mat[7][8] = ((fmt >>> 6) & 1) === 1;
    for (let i = 0; i < 6; i++) mat[5 - i][8] = ((fmt >>> (5 - i)) & 1) === 1;

    for (let i = 0; i < 8; i++) mat[8][n - 1 - i] = ((fmt >>> i) & 1) === 1;
    for (let i = 0; i < 7; i++) mat[n - 1 - i][8] = ((fmt >>> (14 - i)) & 1) === 1;

    // Simple penalty: runs >= 5 + 2x2 blocks
    let penalty = 0;
    for (let r = 0; r < n; r++) {
      let run = 1;
      for (let c = 1; c < n; c++) {
        if (mat[r][c] === mat[r][c - 1]) {
          run++;
          if (run === 5) penalty += 3;
          else if (run > 5) penalty += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let c = 0; c < n; c++) {
      let run = 1;
      for (let r = 1; r < n; r++) {
        if (mat[r][c] === mat[r - 1][c]) {
          run++;
          if (run === 5) penalty += 3;
          else if (run > 5) penalty += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < n - 1; c++) {
        const b = mat[r][c];
        if (mat[r][c + 1] === b && mat[r + 1][c] === b && mat[r + 1][c + 1] === b) {
          penalty += 3;
        }
      }
    }
    return { mat, penalty };
  };

  let best = applyAndScore(0);
  for (let m = 1; m < 8; m++) {
    const candidate = applyAndScore(m);
    if (candidate.penalty < best.penalty) best = candidate;
  }
  return best.mat;
}

export function generateQrSvg(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  const spec = chooseSpec(bytes.length);
  const codewords = encodeCodewords(bytes, spec);
  const matrix = buildMatrix(codewords, spec);
  const quiet = 4;
  const total = spec.size + quiet * 2;

  const paths: string[] = [];
  for (let r = 0; r < spec.size; r++) {
    for (let c = 0; c < spec.size; c++) {
      if (matrix[r][c]) {
        paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${paths.join('')}" fill="#000000"/></svg>`;
}
