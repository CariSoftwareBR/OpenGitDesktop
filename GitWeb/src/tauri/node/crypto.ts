/** Node's `crypto`, as much of it as the backend reads: the Web Crypto equivalents. */
import { Buffer } from 'buffer'

export const randomUUID = (): string => globalThis.crypto.randomUUID()

export const randomBytes = (size: number): Buffer => Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(size)))

export default { randomUUID, randomBytes }
