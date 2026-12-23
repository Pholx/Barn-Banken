/**
 * Barn-Banken Offline SVG QR Code Generator (ISO/IEC 18004, Byte mode, ECC Level L)
 * Supports Versions 1-10 (up to 271 UTF-8 bytes) with zero external dependencies.
 * Dual environment: window.BarnBankenQR & Node CommonJS module.exports.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.BarnBankenQR = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // GF(256) exp/log tables with primitive polynomial 0x11d (285)
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGF() {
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

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const res = new Uint8Array(data.length + ecLen);
    res.set(data, 0);
    for (let i = 0; i < data.length; i++) {
      const coef = res[i];
      if (coef !== 0) {
        for (let j = 1; j < gen.length; j++) {
          res[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return res.slice(data.length);
  }

  // Version table for ECC Level L (ISO/IEC 18004 Table 9)
  // [version, dataCodewords, ecPerBlock, blocksG1, dataG1, blocksG2, dataG2, alignCenters]
  const VERSION_SPECS = [
    null,
    [1,   19,  7, 1, 19, 0,  0, []],
    [2,   34, 10, 1, 34, 0,  0, [6, 18]],
    [3,   55, 15, 1, 55, 0,  0, [6, 22]],
    [4,   80, 20, 1, 80, 0,  0, [6, 26]],
    [5,  108, 26, 1, 108, 0, 0, [6, 30]],
    [6,  136, 18, 2, 68, 0,  0, [6, 34]],
    [7,  156, 20, 2, 78, 0,  0, [6, 22, 38]],
    [8,  194, 24, 2, 97, 0,  0, [6, 24, 42]],
    [9,  232, 30, 2, 116, 0, 0, [6, 26, 46]],
    [10, 274, 18, 2, 68, 2, 69, [6, 28, 50]]
  ];

  // Format info for ECC Level L (01) and mask patterns 0..7 (precomputed BCH(15,5) ^ 0x5412)
  const FORMAT_INFO_L = [
    0x77c4, 0x72f3, 0x7daa, 0x789d,
    0x662f, 0x6318, 0x6c41, 0x6976
  ];

  // Version info for versions 7..10 (BCH(18,6))
  const VERSION_INFO = {
    7: 0x07c94,
    8: 0x085bc,
    9: 0x09a99,
    10: 0x0a4d3
  };

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(String(str)));
    }
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function pickVersion(byteLen) {
    for (let v = 1; v <= 10; v++) {
      const dataCw = VERSION_SPECS[v][1];
      const countBits = v <= 9 ? 8 : 16;
      const neededBits = 4 + countBits + byteLen * 8;
      if (neededBits <= dataCw * 8) return v;
    }
    return null;
  }

  function buildCodewords(bytes, version) {
    const spec = VERSION_SPECS[version];
    const dataCw = spec[1];
    const countBits = version <= 9 ? 8 : 16;
    const bits = [];

    function pushBits(val, len) {
      for (let i = len - 1; i >= 0; i--) {
        bits.push((val >>> i) & 1);
      }
    }

    // Mode indicator: Byte (0100)
    pushBits(0b0100, 4);
    pushBits(bytes.length, countBits);
    for (const b of bytes) pushBits(b, 8);

    // Terminator (up to 4 zeros)
    const maxBits = dataCw * 8;
    const term = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);

    // Pad to byte boundary
    while (bits.length % 8 !== 0) bits.push(0);

    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      data.push(byte);
    }

    const padBytes = [0xec, 0x11];
    let padIdx = 0;
    while (data.length < dataCw) {
      data.push(padBytes[padIdx % 2]);
      padIdx++;
    }

    // Split into blocks & compute ECC
    const ecPerBlock = spec[2];
    const blocksG1 = spec[3];
    const dataG1 = spec[4];
    const blocksG2 = spec[5];
    const dataG2 = spec[6];

    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;

    for (let i = 0; i < blocksG1; i++) {
      const blk = data.slice(offset, offset + dataG1);
      offset += dataG1;
      dataBlocks.push(blk);
      ecBlocks.push(Array.from(rsEncode(new Uint8Array(blk), ecPerBlock)));
    }
    for (let i = 0; i < blocksG2; i++) {
      const blk = data.slice(offset, offset + dataG2);
      offset += dataG2;
      dataBlocks.push(blk);
      ecBlocks.push(Array.from(rsEncode(new Uint8Array(blk), ecPerBlock)));
    }

    // Interleave data codewords then ECC codewords
    const finalCw = [];
    const maxDataLen = Math.max(dataG1, dataG2);
    for (let col = 0; col < maxDataLen; col++) {
      for (const blk of dataBlocks) {
        if (col < blk.length) finalCw.push(blk[col]);
      }
    }
    for (let col = 0; col < ecPerBlock; col++) {
      for (const ec of ecBlocks) {
        if (col < ec.length) finalCw.push(ec[col]);
      }
    }
    return finalCw;
  }

  function createMatrix(version) {
    const size = version * 4 + 17;
    const mat = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
    const reserved = Array.from({ length: size }, () => new Uint8Array(size));

    function setMod(r, c, val, isFunc) {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      mat[r][c] = val ? 1 : 0;
      if (isFunc) reserved[r][c] = 1;
    }

    function drawFinder(top, left) {
      for (let r = -1; r <= 7; r++) {
        for (let c = -1; c <= 7; c++) {
          const rr = top + r;
          const cc = left + c;
          if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
          const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
          const onBorder = r === 0 || r === 6 || c === 0 || c === 6;
          const inCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          setMod(rr, cc, inOuter && (onBorder || inCenter), true);
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Alignment patterns
    const centers = VERSION_SPECS[version][7];
    for (let i = 0; i < centers.length; i++) {
      for (let j = 0; j < centers.length; j++) {
        const cr = centers[i];
        const cc = centers[j];
        if (reserved[cr][cc]) continue;
        for (let r = -2; r <= 2; r++) {
          for (let c = -2; c <= 2; c++) {
            const dark = Math.max(Math.abs(r), Math.abs(c)) !== 1;
            setMod(cr + r, cc + c, dark, true);
          }
        }
      }
    }

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      if (!reserved[6][i]) setMod(6, i, i % 2 === 0, true);
      if (!reserved[i][6]) setMod(i, 6, i % 2 === 0, true);
    }

    // Dark module
    setMod(size - 8, 8, 1, true);

    // Reserve format info strips
    for (let i = 0; i < 9; i++) {
      if (!reserved[8][i]) reserved[8][i] = 1;
      if (!reserved[i][8]) reserved[i][8] = 1;
    }
    for (let i = 0; i < 8; i++) {
      reserved[8][size - 1 - i] = 1;
      reserved[size - 1 - i][8] = 1;
    }

    // Reserve & write version info for v >= 7
    if (version >= 7) {
      const vInfo = VERSION_INFO[version];
      for (let i = 0; i < 18; i++) {
        const bit = (vInfo >>> i) & 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        setMod(a, b, bit, true);
        setMod(b, a, bit, true);
      }
    }

    return { size, mat, reserved };
  }

  function placeData(matObj, codewords) {
    const { size, mat, reserved } = matObj;
    const totalBits = codewords.length * 8;
    let bitIdx = 0;
    let upward = true;

    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let step = 0; step < size; step++) {
        const row = upward ? size - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = col - dx;
          if (reserved[row][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          }
          mat[row][c] = bit;
          bitIdx++;
        }
      }
      upward = !upward;
    }
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function writeFormatInfo(mat, size, mask) {
    const info = FORMAT_INFO_L[mask];
    const bits = [];
    for (let i = 0; i < 15; i++) bits.push((info >>> i) & 1);

    // Top-left copy
    for (let i = 0; i <= 5; i++) mat[8][i] = bits[14 - i];
    mat[8][7] = bits[8];
    mat[8][8] = bits[7];
    mat[7][8] = bits[6];
    for (let i = 0; i <= 5; i++) mat[5 - i][8] = bits[5 - i];

    // Second copy (bottom-left and top-right)
    for (let i = 0; i <= 6; i++) mat[size - 1 - i][8] = bits[14 - i];
    for (let i = 0; i <= 7; i++) mat[8][size - 8 + i] = bits[7 - i];
  }

  function penaltyScore(mat, size) {
    let score = 0;
    // Rule 1: runs of 5+
    for (let r = 0; r < size; r++) {
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        if (mat[r][c] === mat[r][c - 1]) {
          runLen++;
          if (runLen === 5) score += 3;
          else if (runLen > 5) score += 1;
        } else runLen = 1;
      }
    }
    for (let c = 0; c < size; c++) {
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        if (mat[r][c] === mat[r - 1][c]) {
          runLen++;
          if (runLen === 5) score += 3;
          else if (runLen > 5) score += 1;
        } else runLen = 1;
      }
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mat[r][c];
        if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) {
          score += 3;
        }
      }
    }
    // Rule 4: dark ratio balance
    let dark = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) if (mat[r][c] === 1) dark++;
    }
    const pct = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  }

  function encodeMatrix(text) {
    const bytes = utf8Bytes(text);
    const version = pickVersion(bytes.length);
    if (!version) {
      throw new Error('Text is too long for QR version 1-10 (' + bytes.length + ' bytes).');
    }
    const cw = buildCodewords(bytes, version);
    const base = createMatrix(version);
    placeData(base, cw);

    let bestMask = 0;
    let bestScore = Infinity;
    let bestMat = null;

    for (let m = 0; m < 8; m++) {
      const candidate = base.mat.map(row => Int8Array.from(row));
      for (let r = 0; r < base.size; r++) {
        for (let c = 0; c < base.size; c++) {
          if (!base.reserved[r][c] && maskBit(m, r, c)) {
            candidate[r][c] ^= 1;
          }
        }
      }
      writeFormatInfo(candidate, base.size, m);
      const sc = penaltyScore(candidate, base.size);
      if (sc < bestScore) {
        bestScore = sc;
        bestMask = m;
        bestMat = candidate;
      }
    }
    return { version, size: base.size, mask: bestMask, modules: bestMat };
  }

  function toSvg(text, options) {
    const opts = options || {};
    const margin = typeof opts.margin === 'number' ? opts.margin : 4;
    const pixelSize = typeof opts.size === 'number' ? opts.size : 220;
    const fg = opts.fg || '#1a2332';
    const bg = opts.bg || '#ffffff';

    const qr = encodeMatrix(text);
    const dim = qr.size + margin * 2;
    const paths = [];
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.modules[r][c] === 1) {
          paths.push('M' + (c + margin) + ',' + (r + margin) + 'h1v1h-1z');
        }
      }
    }
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + dim + ' ' + dim + '" ' +
      'width="' + pixelSize + '" height="' + pixelSize + '" shape-rendering="crispEdges" ' +
      'role="img" aria-label="QR-kod">' +
      '<rect width="100%" height="100%" fill="' + bg + '"/>' +
      '<path d="' + paths.join('') + '" fill="' + fg + '"/>' +
      '</svg>'
    );
  }

  return {
    encodeMatrix,
    toSvg
  };
});
