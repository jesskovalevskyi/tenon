// Minimal image buffers for attachment tests. They carry the real magic bytes and
// dimension headers the server parses; they are not meant to be decoded by a browser.

export function makePng(width = 320, height = 200) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8; // bit depth
  ihdr[17] = 6; // RGBA
  ihdr[18] = 0;
  ihdr[19] = 0;
  ihdr[20] = 0;
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdr, iend]);
}

export function makeJpeg(width = 640, height = 480) {
  const soi = Buffer.from([0xff, 0xd8]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0; // SOF0
  sof.writeUInt16BE(17, 2);
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3; // components
  sof[10] = 1; sof[11] = 0x22; sof[12] = 0;
  sof[13] = 2; sof[14] = 0x11; sof[15] = 1;
  sof[16] = 3; sof[17] = 0x11; sof[18] = 1;
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, sof, eoi]);
}

export function makeWebp(width = 400, height = 300) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[20] = 0; // flags
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

export function makeSvg() {
  return Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
}

export function makeGif() {
  return Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
}

export function makeHtml() {
  return Buffer.from('<!doctype html><html><body>not an image</body></html>');
}
