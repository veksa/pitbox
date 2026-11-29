// usbmuxd: the Mac's daemon that carries TCP connections to a port on a device, over the cable or the network.

import net from 'node:net';
import {AppleError} from './error.ts';

const USBMUXD = process.env.PITBOX_USBMUXD ?? '/var/run/usbmuxd';

const plistOf = (obj: Record<string, string | number>) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${Object.entries(obj)
    .map(([k, v]) => `<key>${k}</key>${typeof v === 'number' ? `<integer>${v}</integer>` : `<string>${v}</string>`}`)
    .join('')}</dict></plist>`;

/** One usbmuxd message: a 16-byte header (length, version 1 = plist, type 8 = plist, tag) and the plist. */
export const muxPacket = (msg: Record<string, string | number>, tag: number): Buffer => {
  const body = Buffer.from(plistOf({ClientVersionString: 'pitbox', ProgName: 'pitbox', ...msg}));
  const head = Buffer.alloc(16);
  head.writeUInt32LE(16 + body.length, 0);
  head.writeUInt32LE(1, 4);
  head.writeUInt32LE(8, 8);
  head.writeUInt32LE(tag, 12);
  return Buffer.concat([head, body]);
};

/** usbmuxd's device list → its DeviceID for a udid (the plist carries the udid without dashes on newer devices too). */
export const muxDeviceId = (plist: string, udid: string): {id: number; network: boolean}[] => {
  const want = udid.replace(/-/g, '').toUpperCase();
  // Each attached device's facts are in its Properties dict (flat: no nested dict inside).
  return plist
    .split('<key>Properties</key>')
    .slice(1)
    .map(e => e.slice(0, e.indexOf('</dict>')))
    .filter(e => {
      const serial = /<key>SerialNumber<\/key>\s*<string>([^<]+)<\/string>/.exec(e)?.[1] ?? '';
      return serial.replace(/-/g, '').toUpperCase() === want;
    })
    .map(e => ({id: Number(/<key>DeviceID<\/key>\s*<integer>(\d+)<\/integer>/.exec(e)?.[1]), network: /<key>ConnectionType<\/key>\s*<string>Network<\/string>/.test(e)}))
    .filter(d => Number.isInteger(d.id));
};

const readPacket = (sock: net.Socket, timeoutMs: number) =>
  new Promise<{body: string; rest: Buffer}>((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const done = (err?: Error, v?: {body: string; rest: Buffer}) => {
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('error', onError);
      sock.off('close', onClose);
      if (err) reject(err);
      else resolve(v!);
    };
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 16 && buf.length >= buf.readUInt32LE(0)) {
        const len = buf.readUInt32LE(0);
        done(undefined, {body: buf.subarray(16, len).toString(), rest: buf.subarray(len)});
      }
    };
    const onError = (e: Error) => done(e);
    const onClose = () => done(new Error('usbmuxd closed the connection'));
    const timer = setTimeout(() => done(new Error('usbmuxd did not answer')), timeoutMs);
    sock.on('data', onData);
    sock.once('error', onError);
    sock.once('close', onClose);
  });

const muxSocket = () =>
  new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect(USBMUXD, () => resolve(s));
    s.once('error', reject);
  });

/** One request to usbmuxd itself (`ReadPairRecord`), its answer's plist. */
export const muxRequest = async (msg: Record<string, string | number>, timeoutMs = 5000): Promise<string> => {
  const s = await muxSocket();
  try {
    s.write(muxPacket(msg, 3));
    return (await readPacket(s, timeoutMs)).body;
  } finally {
    s.destroy();
  }
};

/**
 * A TCP connection to `port` on the device's loopback, through usbmuxd. A cable connection is preferred over the
 * network. Rejects with usbmuxd's answer when nothing listens there (yet). Bytes the device sent with the answer are
 * pushed back into the socket, so a reader attached afterwards sees them.
 */
export const muxConnect = async (udid: string, port: number, timeoutMs = 5000): Promise<net.Socket> => {
  const list = await muxSocket();
  let devices: {id: number; network: boolean}[];
  try {
    list.write(muxPacket({MessageType: 'ListDevices'}, 1));
    devices = muxDeviceId((await readPacket(list, timeoutMs)).body, udid);
  } finally {
    list.destroy();
  }
  const device = devices.find(d => !d.network) ?? devices[0];
  if (!device) throw new AppleError(`usbmuxd does not see ${udid}`, 'is the device on its cable (or paired over the network) and unlocked?');
  const s = await muxSocket();
  // usbmuxd takes the port in network byte order.
  s.write(muxPacket({MessageType: 'Connect', DeviceID: device.id, PortNumber: ((port & 0xff) << 8) | (port >> 8)}, 2));
  let answer: {body: string; rest: Buffer};
  try {
    answer = await readPacket(s, timeoutMs);
  } catch (e) {
    s.destroy();
    throw e;
  }
  const code = /<key>Number<\/key>\s*<integer>(\d+)<\/integer>/.exec(answer.body)?.[1];
  if (code !== '0') {
    s.destroy();
    throw new Error(`usbmuxd: port ${port} on the device refused (${code ?? '?'})`);
  }
  if (answer.rest.length) s.unshift(answer.rest);
  return s;
};
